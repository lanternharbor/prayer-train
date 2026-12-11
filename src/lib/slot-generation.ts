/**
 * Pure slot-generation algorithm shared by `createPrayerTrain` and
 * `rebuildTrainSchedule`. Decides which prayer type goes in which
 * `{date, slotIndex}` cell of a train's schedule based on:
 *
 *   - the user-selected prayer types (in the order they were picked)
 *   - the subset flagged as "daily anchors" (always-on per day)
 *
 * Algorithm:
 *
 *   anchors  = selectedPrayerTypes filtered by anchorPrayerTypeIds,
 *              preserving the order in anchorPrayerTypeIds
 *   rotators = selectedPrayerTypes - anchors (preserving selection order)
 *
 *   for each day:
 *     for slotIndex 0..slotsPerDay-1:
 *       if slotIndex < anchors.length:
 *         prayer = anchors[slotIndex]
 *       else:
 *         prayer = rotators[rotatorIdx % rotators.length]
 *         rotatorIdx++
 *
 * Backward-compatible: when `anchorPrayerTypeIds` is empty, every
 * slot enters the rotator branch and the output matches the original
 * flat round-robin exactly.
 *
 * Cardinality is enforced upstream (validation + UI):
 *   anchorPrayerTypeIds.length <= slotsPerDay - 1
 *   anchorPrayerTypeIds ⊆ selectedPrayerTypes.id
 * The helper does NOT throw on cardinality violations; it just
 * generates what it's given. If anchors fill all slotsPerDay (which
 * upstream rejects), rotators is empty and the helper falls back to
 * cycling the full selectedPrayerTypes list — same as the no-anchor
 * branch — so output stays deterministic rather than crashing.
 */

export type SlotPrayerType = {
  /** Prisma PrayerType.id */
  id: string;
};

export type SlotInput = {
  trainId: string;
  date: Date;
  slotIndex: number;
  prayerTypeId: string;
};

export function buildSlotData({
  trainId,
  days,
  slotsPerDay,
  prayerTypes,
  anchorPrayerTypeIds,
}: {
  trainId: string;
  days: Date[];
  slotsPerDay: number;
  /** Selected prayer types in user-pick order. */
  prayerTypes: readonly SlotPrayerType[];
  /**
   * Subset of `prayerTypes.id` flagged as daily. Order is meaningful:
   * anchors[0] → slot 0 every day, anchors[1] → slot 1, etc.
   */
  anchorPrayerTypeIds: readonly string[];
}): SlotInput[] {
  if (prayerTypes.length === 0) return [];

  // Partition prayer types into anchors (in caller-supplied anchor
  // order) and rotators (preserving selection order).
  const anchorIdSet = new Set(anchorPrayerTypeIds);
  const anchors: SlotPrayerType[] = anchorPrayerTypeIds
    .map((id) => prayerTypes.find((p) => p.id === id))
    .filter((p): p is SlotPrayerType => p != null);
  const rotators = prayerTypes.filter((p) => !anchorIdSet.has(p.id));

  // Defensive fallback: if validation slipped and anchors fill every
  // slotsPerDay with no rotators, cycle the full prayerTypes list so
  // we still produce a complete schedule instead of throwing.
  const fallbackPool: readonly SlotPrayerType[] =
    rotators.length > 0 ? rotators : prayerTypes;

  const slotData: SlotInput[] = [];
  let rotatorIdx = 0;

  for (const day of days) {
    for (let slotIndex = 0; slotIndex < slotsPerDay; slotIndex++) {
      let prayer: SlotPrayerType;
      if (slotIndex < anchors.length) {
        prayer = anchors[slotIndex];
      } else {
        prayer = fallbackPool[rotatorIdx % fallbackPool.length];
        rotatorIdx++;
      }
      slotData.push({
        trainId,
        date: day,
        slotIndex,
        prayerTypeId: prayer.id,
      });
    }
  }

  return slotData;
}

// ─── Growing slotsPerDay on a live train ────────────────────

/** Upper bound on slotsPerDay, shared by the create + rebuild schemas. */
export const MAX_SLOTS_PER_DAY = 24;

/**
 * Values offered by the slots-per-day selectors. The create wizard
 * shows 1/2/3/5; the live-train editor adds a few larger steps for
 * trains that fill up fast (up to hourly, i.e. 24).
 */
const SLOTS_PER_DAY_LADDER = [1, 2, 3, 4, 5, 6, 8, 10, 12, MAX_SLOTS_PER_DAY];

/**
 * Choices for the live-train slots-per-day selector: the current value
 * first, then every ladder step above it. Increase-only by design, so
 * a claimed slot can never be orphaned at a removed slotIndex. The
 * current value is always included even when it's off-ladder (a train
 * created at 7, or one bumped by hand).
 */
export function slotsPerDayChoices(current: number): number[] {
  const above = SLOTS_PER_DAY_LADDER.filter(
    (n) => n > current && n <= MAX_SLOTS_PER_DAY,
  );
  return [current, ...above];
}

/**
 * True when the organizer changed which prayers are on the train or
 * which are daily anchors. Prayer selection compares as a set (pick
 * order alone isn't a change worth reshuffling open slots for);
 * anchors compare in order because anchors[i] owns slotIndex i.
 *
 * `rebuildTrainSchedule` only re-deals OPEN slots when this is true,
 * so a pure slots-per-day increase never touches existing slots.
 */
export function scheduleMixChanged({
  currentPrayerTypeIds,
  currentAnchorIds,
  nextPrayerTypeIds,
  nextAnchorIds,
}: {
  currentPrayerTypeIds: readonly string[];
  currentAnchorIds: readonly string[];
  nextPrayerTypeIds: readonly string[];
  nextAnchorIds: readonly string[];
}): boolean {
  const current = new Set(currentPrayerTypeIds);
  const next = new Set(nextPrayerTypeIds);
  if (current.size !== next.size) return true;
  for (const id of next) if (!current.has(id)) return true;
  if (currentAnchorIds.length !== nextAnchorIds.length) return true;
  return currentAnchorIds.some((id, i) => id !== nextAnchorIds[i]);
}

/**
 * New OPEN slots for a slotsPerDay increase on a live train.
 *
 * Fills only the `(day, slotIndex)` cells with
 * `fromSlotsPerDay <= slotIndex < toSlotsPerDay` that aren't already
 * occupied; existing slots are never returned or modified.
 *
 * Prayer choice, per day:
 *   1. Every daily anchor not already on the day gets one new cell:
 *      its own slotIndex (anchors[i] → i) when that cell is new,
 *      otherwise the earliest new cell left. An anchor already on the
 *      day is never added again.
 *   2. Every other new cell takes the next rotator. The rotation
 *      cursor carries across days, and a rotator already prayed that
 *      day (in an existing slot or a cell filled earlier in this pass)
 *      is skipped when another rotator is free. When every rotator is
 *      already on the day the repeat is unavoidable and the cursor's
 *      pick is used.
 *
 * `days` must be the exact Date values already stored on the train's
 * slots (UTC midnight in production). Days are matched by timestamp,
 * not re-derived from local midnight, so the new rows share their
 * day's date exactly.
 */
export function buildAddedSlotData({
  trainId,
  days,
  fromSlotsPerDay,
  toSlotsPerDay,
  prayerTypes,
  anchorPrayerTypeIds,
  existingSlots,
}: {
  trainId: string;
  days: readonly Date[];
  fromSlotsPerDay: number;
  toSlotsPerDay: number;
  /** Selected prayer types in rotation order. */
  prayerTypes: readonly SlotPrayerType[];
  anchorPrayerTypeIds: readonly string[];
  /** Slots already on `days` (any status), for occupancy + repeats. */
  existingSlots: readonly {
    date: Date;
    slotIndex: number;
    prayerTypeId: string;
  }[];
}): SlotInput[] {
  if (prayerTypes.length === 0 || toSlotsPerDay <= fromSlotsPerDay) return [];

  // Same partition + fallback as buildSlotData.
  const anchorIdSet = new Set(anchorPrayerTypeIds);
  const anchors: SlotPrayerType[] = anchorPrayerTypeIds
    .map((id) => prayerTypes.find((p) => p.id === id))
    .filter((p): p is SlotPrayerType => p != null);
  const rotators = prayerTypes.filter((p) => !anchorIdSet.has(p.id));
  const pool: readonly SlotPrayerType[] =
    rotators.length > 0 ? rotators : prayerTypes;

  // Per-day occupancy and prayers-in-use, keyed by exact timestamp.
  const occupiedByDay = new Map<number, Set<number>>();
  const usedByDay = new Map<number, Set<string>>();
  for (const s of existingSlots) {
    const key = s.date.getTime();
    if (!occupiedByDay.has(key)) occupiedByDay.set(key, new Set());
    if (!usedByDay.has(key)) usedByDay.set(key, new Set());
    occupiedByDay.get(key)!.add(s.slotIndex);
    usedByDay.get(key)!.add(s.prayerTypeId);
  }

  const added: SlotInput[] = [];
  let cursor = 0;

  for (const day of days) {
    const key = day.getTime();
    const occupied = occupiedByDay.get(key) ?? new Set<number>();
    const used = usedByDay.get(key) ?? new Set<string>();

    const newCells: number[] = [];
    for (let i = fromSlotsPerDay; i < toSlotsPerDay; i++) {
      if (!occupied.has(i)) newCells.push(i);
    }

    // Daily anchors missing from this day go first. An earlier rebuild
    // can leave a day whose low cells are all claimed rotators, so the
    // anchor's own slotIndex isn't always free. An anchor keeps its own
    // slotIndex when that cell is new (novena runs follow
    // (prayerTypeId, slotIndex)); otherwise it takes the earliest new
    // cell left.
    const anchorCells = new Map<number, SlotPrayerType>();
    const displaced: SlotPrayerType[] = [];
    anchors.forEach((anchor, home) => {
      if (used.has(anchor.id)) return;
      used.add(anchor.id);
      if (newCells.includes(home)) anchorCells.set(home, anchor);
      else displaced.push(anchor);
    });
    for (const anchor of displaced) {
      const cell = newCells.find((i) => !anchorCells.has(i));
      if (cell === undefined) break;
      anchorCells.set(cell, anchor);
    }

    for (const slotIndex of newCells) {
      let prayer: SlotPrayerType;
      const anchor = anchorCells.get(slotIndex);
      if (anchor) {
        prayer = anchor;
      } else {
        let offset = 0;
        while (
          offset < pool.length &&
          used.has(pool[(cursor + offset) % pool.length].id)
        ) {
          offset++;
        }
        // Every rotator already on this day: take the cursor's pick.
        if (offset === pool.length) offset = 0;
        prayer = pool[(cursor + offset) % pool.length];
        cursor += offset + 1;
      }

      used.add(prayer.id);
      added.push({ trainId, date: day, slotIndex, prayerTypeId: prayer.id });
    }
  }

  return added;
}

/**
 * Filter a full theoretical schedule down to a specific set of
 * `(date, slotIndex)` cells. Used by `rebuildTrainSchedule` after
 * computing the theoretical schedule for affected days — only the
 * cells we just deleted (the OPEN-future positions) get re-inserted.
 * Cells occupied by surviving CLAIMED slots stay untouched, which
 * keeps the unique `(trainId, date, slotIndex)` index happy and
 * preserves existing claims.
 *
 * Dates are normalized to local midnight on both sides before
 * comparison so timezone-shifted equivalents still match.
 */
export function filterSlotsToOpenCells(
  fullSchedule: readonly SlotInput[],
  openCells: Iterable<{ date: Date; slotIndex: number }>,
): SlotInput[] {
  const keys = new Set<string>();
  for (const c of openCells) {
    const d = new Date(c.date);
    d.setHours(0, 0, 0, 0);
    keys.add(`${d.toISOString()}:${c.slotIndex}`);
  }
  return fullSchedule.filter((slot) => {
    const d = new Date(slot.date);
    d.setHours(0, 0, 0, 0);
    return keys.has(`${d.toISOString()}:${slot.slotIndex}`);
  });
}
