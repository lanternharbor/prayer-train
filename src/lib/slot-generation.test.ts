import { describe, expect, it } from "vitest";
import {
  buildAddedSlotData,
  buildSlotData,
  MAX_SLOTS_PER_DAY,
  scheduleMixChanged,
  slotsPerDayChoices,
  type SlotPrayerType,
} from "./slot-generation";

/**
 * Anchor-algorithm coverage. Trains run real volunteers' calendars, so
 * the algorithm needs to be deterministic and backward-compatible with
 * the legacy round-robin (no anchors → same output as before).
 */

const day = (n: number) => new Date(2026, 4, n); // 2026-05-n, fixed
const days = (count: number) => Array.from({ length: count }, (_, i) => day(i + 1));

const pt = (id: string): SlotPrayerType => ({ id });

const slotIdsByDay = (slots: { date: Date; slotIndex: number; prayerTypeId: string }[]) => {
  // Group by day → array-of-arrays of prayerTypeIds in slotIndex order
  const grouped = new Map<string, string[]>();
  for (const s of slots) {
    const key = s.date.toISOString();
    if (!grouped.has(key)) grouped.set(key, []);
    const arr = grouped.get(key)!;
    arr[s.slotIndex] = s.prayerTypeId;
  }
  return Array.from(grouped.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, ids]) => ids);
};

describe("buildSlotData", () => {
  it("returns empty when prayerTypes is empty", () => {
    expect(
      buildSlotData({
        trainId: "t1",
        days: days(3),
        slotsPerDay: 3,
        prayerTypes: [],
        anchorPrayerTypeIds: [],
      }),
    ).toEqual([]);
  });

  describe("with no anchors (legacy round-robin)", () => {
    it("matches the original round-robin pattern exactly", () => {
      const prayerTypes = ["a", "b", "c", "d", "e"].map(pt);
      const slots = buildSlotData({
        trainId: "t1",
        days: days(3),
        slotsPerDay: 3,
        prayerTypes,
        anchorPrayerTypeIds: [],
      });
      // Day 1: a, b, c · Day 2: d, e, a · Day 3: b, c, d
      expect(slotIdsByDay(slots)).toEqual([
        ["a", "b", "c"],
        ["d", "e", "a"],
        ["b", "c", "d"],
      ]);
    });

    it("cycles a single prayer across all slots when only one is selected", () => {
      const slots = buildSlotData({
        trainId: "t1",
        days: days(2),
        slotsPerDay: 3,
        prayerTypes: [pt("a")],
        anchorPrayerTypeIds: [],
      });
      expect(slotIdsByDay(slots)).toEqual([
        ["a", "a", "a"],
        ["a", "a", "a"],
      ]);
    });
  });

  describe("with one anchor", () => {
    it("puts the anchor in slot 0 of every day; remaining slots rotate non-anchors", () => {
      const prayerTypes = ["rosary", "mercy", "adoration", "litany", "memorare"].map(pt);
      const slots = buildSlotData({
        trainId: "t1",
        days: days(4),
        slotsPerDay: 3,
        prayerTypes,
        anchorPrayerTypeIds: ["rosary"],
      });
      const byDay = slotIdsByDay(slots);
      // Slot 0 every day = rosary
      for (const day of byDay) {
        expect(day[0]).toBe("rosary");
      }
      // Slots 1+2 cycle the 4 non-anchor prayers
      // Day 1: mercy, adoration · Day 2: litany, memorare · Day 3: mercy, adoration · Day 4: litany, memorare
      expect(byDay).toEqual([
        ["rosary", "mercy", "adoration"],
        ["rosary", "litany", "memorare"],
        ["rosary", "mercy", "adoration"],
        ["rosary", "litany", "memorare"],
      ]);
    });

    it("anchored novena lands in slot 0 every day so a 9-day claim succeeds", () => {
      const slots = buildSlotData({
        trainId: "t1",
        days: days(9),
        slotsPerDay: 3,
        prayerTypes: [pt("novena-9d"), pt("rosary"), pt("mercy")],
        anchorPrayerTypeIds: ["novena-9d"],
      });
      const slot0s = slots.filter((s) => s.slotIndex === 0);
      expect(slot0s).toHaveLength(9);
      // Consecutive days, all the novena → matches the same-slotIndex
      // novena-claim query in claim-guard.ts.
      for (const s of slot0s) {
        expect(s.prayerTypeId).toBe("novena-9d");
      }
    });
  });

  describe("with multiple anchors", () => {
    it("preserves anchor order across slot positions", () => {
      const slots = buildSlotData({
        trainId: "t1",
        days: days(2),
        slotsPerDay: 3,
        prayerTypes: [pt("a"), pt("b"), pt("c"), pt("rotator")],
        anchorPrayerTypeIds: ["b", "a"], // intentionally non-canonical order
      });
      const byDay = slotIdsByDay(slots);
      // anchors[0]=b → slot 0, anchors[1]=a → slot 1, rotator fills slot 2
      expect(byDay).toEqual([
        ["b", "a", "c"],
        ["b", "a", "rotator"],
      ]);
    });

    it("two anchors + one rotator on 3 slots/day: rotator repeats every day", () => {
      const slots = buildSlotData({
        trainId: "t1",
        days: days(3),
        slotsPerDay: 3,
        prayerTypes: [pt("anc1"), pt("anc2"), pt("rot")],
        anchorPrayerTypeIds: ["anc1", "anc2"],
      });
      expect(slotIdsByDay(slots)).toEqual([
        ["anc1", "anc2", "rot"],
        ["anc1", "anc2", "rot"],
        ["anc1", "anc2", "rot"],
      ]);
    });

    it("one anchor + one rotator on 2 slots/day", () => {
      const slots = buildSlotData({
        trainId: "t1",
        days: days(3),
        slotsPerDay: 2,
        prayerTypes: [pt("rosary"), pt("mercy")],
        anchorPrayerTypeIds: ["rosary"],
      });
      expect(slotIdsByDay(slots)).toEqual([
        ["rosary", "mercy"],
        ["rosary", "mercy"],
        ["rosary", "mercy"],
      ]);
    });
  });

  describe("defensive fallbacks", () => {
    it("ignores anchor IDs that aren't in the prayerTypes list", () => {
      // A stale anchor ID (prayer was removed from the train) should
      // be silently dropped; the algorithm still produces a complete
      // schedule from what's left.
      const slots = buildSlotData({
        trainId: "t1",
        days: days(2),
        slotsPerDay: 2,
        prayerTypes: [pt("a"), pt("b")],
        anchorPrayerTypeIds: ["c"], // not in prayerTypes
      });
      // Falls through to round-robin
      expect(slotIdsByDay(slots)).toEqual([
        ["a", "b"],
        ["a", "b"],
      ]);
    });

    it("falls back to cycling all prayerTypes if anchors fill every slot (upstream should reject this)", () => {
      // anchors.length === slotsPerDay → rotators empty.
      // Validation rejects this case, but the helper shouldn't crash.
      const slots = buildSlotData({
        trainId: "t1",
        days: days(2),
        slotsPerDay: 2,
        prayerTypes: [pt("a"), pt("b")],
        anchorPrayerTypeIds: ["a", "b"],
      });
      // Slots filled by anchors; output is deterministic
      expect(slotIdsByDay(slots)).toEqual([
        ["a", "b"],
        ["a", "b"],
      ]);
    });
  });

  describe("filterSlotsToOpenCells (rebuild path)", () => {
    it("returns only cells listed as open, preserves the rest", async () => {
      const { filterSlotsToOpenCells } = await import("./slot-generation");
      const schedule = buildSlotData({
        trainId: "t1",
        days: days(2),
        slotsPerDay: 3,
        prayerTypes: [pt("a"), pt("b"), pt("c")],
        anchorPrayerTypeIds: ["a"],
      });
      // Day 1 slot 1 + slot 2 are open; slot 0 stays (claimed).
      // Day 2 all three slots are open.
      const openCells = [
        { date: day(1), slotIndex: 1 },
        { date: day(1), slotIndex: 2 },
        { date: day(2), slotIndex: 0 },
        { date: day(2), slotIndex: 1 },
        { date: day(2), slotIndex: 2 },
      ];
      const filtered = filterSlotsToOpenCells(schedule, openCells);
      expect(filtered).toHaveLength(5);
      // Day 1 slot 0 (where anchor would land) is correctly omitted —
      // because it's already CLAIMED with some old prayer.
      const day1Slot0 = filtered.find(
        (s) => s.date.getTime() === day(1).getTime() && s.slotIndex === 0,
      );
      expect(day1Slot0).toBeUndefined();
      // Day 2 slot 0 IS in the output and holds the anchor.
      const day2Slot0 = filtered.find(
        (s) => s.date.getTime() === day(2).getTime() && s.slotIndex === 0,
      );
      expect(day2Slot0?.prayerTypeId).toBe("a");
    });

    it("returns empty when openCells is empty", async () => {
      const { filterSlotsToOpenCells } = await import("./slot-generation");
      const schedule = buildSlotData({
        trainId: "t1",
        days: days(3),
        slotsPerDay: 3,
        prayerTypes: [pt("a"), pt("b")],
        anchorPrayerTypeIds: [],
      });
      expect(filterSlotsToOpenCells(schedule, [])).toEqual([]);
    });

    it("normalizes dates to local midnight on both sides", async () => {
      const { filterSlotsToOpenCells } = await import("./slot-generation");
      const schedule = buildSlotData({
        trainId: "t1",
        days: [day(1)],
        slotsPerDay: 2,
        prayerTypes: [pt("a"), pt("b")],
        anchorPrayerTypeIds: [],
      });
      // openCell with the same calendar day but a non-midnight time
      const nonMidnight = new Date(day(1));
      nonMidnight.setHours(14, 30, 0, 0);
      const filtered = filterSlotsToOpenCells(schedule, [
        { date: nonMidnight, slotIndex: 0 },
        { date: nonMidnight, slotIndex: 1 },
      ]);
      expect(filtered).toHaveLength(2);
    });
  });

  describe("trainId + date + slotIndex shape", () => {
    it("stamps every slot with the provided trainId", () => {
      const slots = buildSlotData({
        trainId: "train-xyz",
        days: days(2),
        slotsPerDay: 3,
        prayerTypes: [pt("a"), pt("b")],
        anchorPrayerTypeIds: [],
      });
      for (const s of slots) {
        expect(s.trainId).toBe("train-xyz");
      }
    });

    it("generates days × slotsPerDay total slots", () => {
      const slots = buildSlotData({
        trainId: "t1",
        days: days(7),
        slotsPerDay: 3,
        prayerTypes: [pt("a"), pt("b"), pt("c")],
        anchorPrayerTypeIds: [],
      });
      expect(slots).toHaveLength(21);
    });

    it("returns slotIndex values 0..slotsPerDay-1 for each day", () => {
      const slots = buildSlotData({
        trainId: "t1",
        days: days(2),
        slotsPerDay: 3,
        prayerTypes: [pt("a"), pt("b")],
        anchorPrayerTypeIds: [],
      });
      const indexes = slots.filter((s) => s.date.getTime() === day(1).getTime())
        .map((s) => s.slotIndex)
        .sort();
      expect(indexes).toEqual([0, 1, 2]);
    });
  });
});

// ─── slotsPerDay increase on a live train ─────────────────────

/** Days stored at UTC midnight, the way production writes them. */
const utcDay = (n: number) => new Date(Date.UTC(2026, 11, n));

/** Existing slots for `dayList`, built by the create-time algorithm. */
const existingFor = (
  dayList: Date[],
  slotsPerDay: number,
  ids: string[],
  anchorIds: string[] = [],
) =>
  buildSlotData({
    trainId: "t1",
    days: dayList,
    slotsPerDay,
    prayerTypes: ids.map(pt),
    anchorPrayerTypeIds: anchorIds,
  });

describe("slotsPerDayChoices", () => {
  it("starts at the current value and only offers larger steps", () => {
    expect(slotsPerDayChoices(3)).toEqual([3, 4, 5, 6, 8, 10, 12, 24]);
    expect(slotsPerDayChoices(1)).toEqual([1, 2, 3, 4, 5, 6, 8, 10, 12, 24]);
  });

  it("keeps an off-ladder current value as the first choice", () => {
    expect(slotsPerDayChoices(7)).toEqual([7, 8, 10, 12, 24]);
  });

  it("offers nothing above the validation max", () => {
    expect(slotsPerDayChoices(MAX_SLOTS_PER_DAY)).toEqual([MAX_SLOTS_PER_DAY]);
  });
});

describe("scheduleMixChanged", () => {
  const base = {
    currentPrayerTypeIds: ["a", "b", "c"],
    currentAnchorIds: ["a"],
  };

  it("is false when the selection and anchors are unchanged", () => {
    expect(
      scheduleMixChanged({
        ...base,
        nextPrayerTypeIds: ["a", "b", "c"],
        nextAnchorIds: ["a"],
      }),
    ).toBe(false);
  });

  it("ignores pick order for the prayer selection", () => {
    expect(
      scheduleMixChanged({
        ...base,
        nextPrayerTypeIds: ["c", "a", "b"],
        nextAnchorIds: ["a"],
      }),
    ).toBe(false);
  });

  it("is true when a prayer is added or removed", () => {
    expect(
      scheduleMixChanged({
        ...base,
        nextPrayerTypeIds: ["a", "b", "c", "d"],
        nextAnchorIds: ["a"],
      }),
    ).toBe(true);
    expect(
      scheduleMixChanged({
        ...base,
        nextPrayerTypeIds: ["a", "b"],
        nextAnchorIds: ["a"],
      }),
    ).toBe(true);
    expect(
      scheduleMixChanged({
        ...base,
        nextPrayerTypeIds: ["a", "b", "d"],
        nextAnchorIds: ["a"],
      }),
    ).toBe(true);
  });

  it("is true when anchors change, including their order", () => {
    expect(
      scheduleMixChanged({
        ...base,
        nextPrayerTypeIds: ["a", "b", "c"],
        nextAnchorIds: ["a", "b"],
      }),
    ).toBe(true);
    expect(
      scheduleMixChanged({
        currentPrayerTypeIds: ["a", "b", "c"],
        currentAnchorIds: ["a", "b"],
        nextPrayerTypeIds: ["a", "b", "c"],
        nextAnchorIds: ["b", "a"],
      }),
    ).toBe(true);
  });
});

describe("buildAddedSlotData", () => {
  it("adds only the new slotIndex cells, on every given day", () => {
    const dayList = [utcDay(10), utcDay(11), utcDay(12)];
    const ids = ["a", "b", "c", "d", "e"];
    const added = buildAddedSlotData({
      trainId: "t1",
      days: dayList,
      fromSlotsPerDay: 3,
      toSlotsPerDay: 5,
      prayerTypes: ids.map(pt),
      anchorPrayerTypeIds: [],
      existingSlots: existingFor(dayList, 3, ids),
    });
    expect(added).toHaveLength(6);
    expect(added.every((s) => s.slotIndex === 3 || s.slotIndex === 4)).toBe(true);
    expect(added.every((s) => s.trainId === "t1")).toBe(true);
  });

  it("reuses the exact stored day dates (UTC midnight), not local midnight", () => {
    const dayList = [utcDay(10), utcDay(11)];
    const added = buildAddedSlotData({
      trainId: "t1",
      days: dayList,
      fromSlotsPerDay: 3,
      toSlotsPerDay: 4,
      prayerTypes: [pt("a"), pt("b"), pt("c"), pt("d")],
      anchorPrayerTypeIds: [],
      existingSlots: existingFor(dayList, 3, ["a", "b", "c", "d"]),
    });
    expect(added.map((s) => s.date.toISOString())).toEqual([
      "2026-12-10T00:00:00.000Z",
      "2026-12-11T00:00:00.000Z",
    ]);
    // Same Date instances the caller passed in.
    expect(added[0].date).toBe(dayList[0]);
  });

  it("avoids repeating a prayer already on that day when it can", () => {
    // 3 → 5 with five rotators: the original 3 + the 2 new cells
    // can always be five distinct prayers.
    const dayList = [utcDay(10), utcDay(11), utcDay(12), utcDay(13)];
    const ids = ["a", "b", "c", "d", "e"];
    const existing = existingFor(dayList, 3, ids);
    const added = buildAddedSlotData({
      trainId: "t1",
      days: dayList,
      fromSlotsPerDay: 3,
      toSlotsPerDay: 5,
      prayerTypes: ids.map(pt),
      anchorPrayerTypeIds: [],
      existingSlots: existing,
    });
    const grouped = slotIdsByDay([...existing, ...added]);
    for (const dayIds of grouped) {
      expect(new Set(dayIds).size).toBe(5);
    }
    // Day 1 existing is a, b, c so the new cells are d, e.
    expect(grouped[0]).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("repeats only when every rotator is already on the day", () => {
    const dayList = [utcDay(10)];
    const ids = ["a", "b", "c"];
    const added = buildAddedSlotData({
      trainId: "t1",
      days: dayList,
      fromSlotsPerDay: 3,
      toSlotsPerDay: 5,
      prayerTypes: ids.map(pt),
      anchorPrayerTypeIds: [],
      existingSlots: existingFor(dayList, 3, ids),
    });
    expect(added).toHaveLength(2);
    // Unavoidable repeats still rotate rather than stacking one prayer.
    expect(added.map((s) => s.prayerTypeId)).toEqual(["a", "b"]);
  });

  it("never puts an anchor in a new rotating cell", () => {
    const dayList = [utcDay(10), utcDay(11), utcDay(12)];
    const ids = ["rosary", "mercy", "litany", "memorare"];
    const added = buildAddedSlotData({
      trainId: "t1",
      days: dayList,
      fromSlotsPerDay: 3,
      toSlotsPerDay: 5,
      prayerTypes: ids.map(pt),
      anchorPrayerTypeIds: ["rosary"],
      existingSlots: existingFor(dayList, 3, ids, ["rosary"]),
    });
    expect(added.some((s) => s.prayerTypeId === "rosary")).toBe(false);
  });

  it("places a new anchor in its own slotIndex when anchors grow with the count", () => {
    // Organizer goes 3 → 5 and marks four daily prayers in the same
    // submit. The re-deal already put anchors a, b, c in slots 0..2;
    // slot 3 belongs to anchors[3] and slot 4 is the lone rotator.
    const dayList = [utcDay(10)];
    const ids = ["a", "b", "c", "d", "e"];
    const added = buildAddedSlotData({
      trainId: "t1",
      days: dayList,
      fromSlotsPerDay: 3,
      toSlotsPerDay: 5,
      prayerTypes: ids.map(pt),
      anchorPrayerTypeIds: ["a", "b", "c", "d"],
      existingSlots: existingFor(dayList, 3, ids, ["a", "b", "c"]),
    });
    expect(added.map((s) => [s.slotIndex, s.prayerTypeId])).toEqual([
      [3, "d"],
      [4, "e"],
    ]);
  });

  it("puts a missing daily prayer back in the first grown cell", () => {
    // Shape of a real train going 5 → 10: one anchor plus eight
    // rotators. An earlier rebuild kept claimed slots in place, so on
    // Dec 11 slots 0..4 are five claimed rotators and the anchor is
    // gone. Dec 12 has the normal layout with the anchor in slot 0.
    const rotatorIds = ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"];
    const ids = ["anchor", ...rotatorIds];
    const dayList = [utcDay(11), utcDay(12)];
    const existing = [
      ...rotatorIds.slice(0, 5).map((id, slotIndex) => ({
        trainId: "t1",
        date: utcDay(11),
        slotIndex,
        prayerTypeId: id,
      })),
      ...existingFor([utcDay(12)], 5, ids, ["anchor"]),
    ];
    const added = buildAddedSlotData({
      trainId: "t1",
      days: dayList,
      fromSlotsPerDay: 5,
      toSlotsPerDay: 10,
      prayerTypes: ids.map(pt),
      anchorPrayerTypeIds: ["anchor"],
      existingSlots: existing,
    });

    const dec11 = added.filter((s) => s.date === dayList[0]);
    expect(dec11[0]).toMatchObject({ slotIndex: 5, prayerTypeId: "anchor" });

    const newCount = 10;
    const minRepeats = Math.max(0, newCount - ids.length);
    for (const dayIds of slotIdsByDay([...existing, ...added])) {
      expect(dayIds).toHaveLength(newCount);
      // The anchor is on every day exactly once.
      expect(dayIds.filter((id) => id === "anchor")).toHaveLength(1);
      // Only the unavoidable repeats: 10 cells, 9 distinct prayers.
      expect(dayIds.length - new Set(dayIds).size).toBeLessThanOrEqual(minRepeats);
    }
  });

  it("keeps a missing anchor in its own slotIndex when that cell is new", () => {
    // Anchors a..d, growing 3 → 5. Slot 0 on this day holds a claimed
    // rotator, so a is missing and d's home (slot 3) is new. d stays
    // home so its novena runs line up; a takes the next new cell.
    const dayList = [utcDay(10)];
    const existing = [
      { date: utcDay(10), slotIndex: 0, prayerTypeId: "x" },
      { date: utcDay(10), slotIndex: 1, prayerTypeId: "b" },
      { date: utcDay(10), slotIndex: 2, prayerTypeId: "c" },
    ];
    const added = buildAddedSlotData({
      trainId: "t1",
      days: dayList,
      fromSlotsPerDay: 3,
      toSlotsPerDay: 5,
      prayerTypes: ["a", "b", "c", "d", "x"].map(pt),
      anchorPrayerTypeIds: ["a", "b", "c", "d"],
      existingSlots: existing,
    });
    expect(added.map((s) => [s.slotIndex, s.prayerTypeId])).toEqual([
      [3, "d"],
      [4, "a"],
    ]);
  });

  it("skips cells that are already occupied instead of colliding", () => {
    // A day bumped by hand earlier already has slotIndex 3.
    const dayList = [utcDay(10)];
    const existing = [
      ...existingFor(dayList, 3, ["a", "b", "c", "d", "e"]),
      { trainId: "t1", date: utcDay(10), slotIndex: 3, prayerTypeId: "d" },
    ];
    const added = buildAddedSlotData({
      trainId: "t1",
      days: dayList,
      fromSlotsPerDay: 3,
      toSlotsPerDay: 5,
      prayerTypes: ["a", "b", "c", "d", "e"].map(pt),
      anchorPrayerTypeIds: [],
      existingSlots: existing,
    });
    expect(added.map((s) => [s.slotIndex, s.prayerTypeId])).toEqual([[4, "e"]]);
  });

  it("matches days by timestamp even when existing Date objects are distinct instances", () => {
    const added = buildAddedSlotData({
      trainId: "t1",
      days: [utcDay(10)],
      fromSlotsPerDay: 1,
      toSlotsPerDay: 2,
      prayerTypes: [pt("a"), pt("b")],
      anchorPrayerTypeIds: [],
      existingSlots: [{ date: utcDay(10), slotIndex: 0, prayerTypeId: "a" }],
    });
    expect(added.map((s) => s.prayerTypeId)).toEqual(["b"]);
  });

  it("returns nothing when the count doesn't grow or there are no prayers", () => {
    const common = {
      trainId: "t1",
      days: [utcDay(10)],
      anchorPrayerTypeIds: [],
      existingSlots: [],
    };
    expect(
      buildAddedSlotData({
        ...common,
        fromSlotsPerDay: 3,
        toSlotsPerDay: 3,
        prayerTypes: [pt("a")],
      }),
    ).toEqual([]);
    expect(
      buildAddedSlotData({
        ...common,
        fromSlotsPerDay: 3,
        toSlotsPerDay: 5,
        prayerTypes: [],
      }),
    ).toEqual([]);
  });

  it("keeps the rotation balanced across days", () => {
    // 10 days, 3 → 5, five rotators: each prayer should land in the
    // new cells an equal number of times (20 cells / 5 prayers).
    const dayList = Array.from({ length: 10 }, (_, i) => utcDay(i + 1));
    const ids = ["a", "b", "c", "d", "e"];
    const added = buildAddedSlotData({
      trainId: "t1",
      days: dayList,
      fromSlotsPerDay: 3,
      toSlotsPerDay: 5,
      prayerTypes: ids.map(pt),
      anchorPrayerTypeIds: [],
      existingSlots: existingFor(dayList, 3, ids),
    });
    const counts = new Map<string, number>();
    for (const s of added) counts.set(s.prayerTypeId, (counts.get(s.prayerTypeId) ?? 0) + 1);
    expect([...counts.values()]).toEqual([4, 4, 4, 4, 4]);
  });
});
