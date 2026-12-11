"use client";

import { useState } from "react";
import { LocaleLink as Link } from "@/components/locale-link";
import { rebuildTrainSchedule } from "@/lib/actions";
import {
  PrayerTypePicker,
  type PrayerTypeCard,
  type PrayerTypePickerStrings,
} from "@/components/prayer-type-picker";
import { Loader2 } from "lucide-react";
import type { PrayerCategory } from "@/generated/prisma/client";
import { t as interpolate } from "@/i18n/format";
import {
  scheduleMixChanged,
  slotsPerDayChoices,
} from "@/lib/slot-generation";

/**
 * Client form for `/p/<slug>/manage/schedule`. Wraps the shared
 * `PrayerTypePicker` plus a slots-per-day selector and submits to
 * `rebuildTrainSchedule`.
 *
 * Slots per day can only grow from the train's current value, so a
 * claimed slot is never orphaned. Anchor handling mirrors the create
 * wizard: unselecting a prayer also drops its anchor, and the anchor
 * list is trimmed when the selected slots per day comes back down.
 *
 * The banner and button label follow what the server will do: a
 * submit that only raises slots per day is purely additive ("Add
 * slots"); changing the prayers or daily picks re-deals open slots
 * ("Rebuild schedule"). `scheduleMixChanged` is the same check the
 * action runs.
 */
export function EditScheduleForm({
  trainId,
  slug,
  currentSlotsPerDay,
  prayerTypes,
  initialSelectedIds,
  initialAnchorIds,
  prayerCategoryLabels,
  pickerStrings,
  rebuildBanner,
  slotsStrings,
  submitStrings,
}: {
  trainId: string;
  slug: string;
  currentSlotsPerDay: number;
  prayerTypes: readonly PrayerTypeCard[];
  initialSelectedIds: readonly string[];
  initialAnchorIds: readonly string[];
  prayerCategoryLabels: Record<PrayerCategory, string>;
  pickerStrings: PrayerTypePickerStrings;
  /** Server-pluralized "N open slots will be replaced…" copy. */
  rebuildBanner: string;
  slotsStrings: {
    label: string;
    help: string;
    /** "{count} (current)" */
    currentOption: string;
    /** {from}/{to} template, shown when the submit only adds slots. */
    bannerAddSlots: string;
    /** {from}/{to} template, shown under the re-deal banner. */
    bannerAddSlotsWithRebuild: string;
  };
  submitStrings: {
    submitButton: string;
    submitting: string;
    addSlotsButton: string;
    addingSlots: string;
    cancelLink: string;
  };
}) {
  const [slotsPerDay, setSlotsPerDay] = useState(currentSlotsPerDay);
  const maxAnchors = Math.max(0, slotsPerDay - 1);
  const [selectedIds, setSelectedIds] = useState<string[]>(
    [...initialSelectedIds],
  );
  // Clamp the pre-filled anchors to the cardinality cap on first
  // render, in case a prior schedule had more anchors than the new
  // rules allow (defensive; the create-time rule has always been
  // enforced, but it's cheap to be safe).
  const [anchorIds, setAnchorIds] = useState<string[]>(
    [...initialAnchorIds].slice(0, maxAnchors),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choices = slotsPerDayChoices(currentSlotsPerDay);
  const growing = slotsPerDay > currentSlotsPerDay;
  const mixChanged = scheduleMixChanged({
    currentPrayerTypeIds: initialSelectedIds,
    currentAnchorIds: initialAnchorIds,
    nextPrayerTypeIds: selectedIds,
    nextAnchorIds: anchorIds,
  });
  const addOnly = growing && !mixChanged;

  // Same pattern as the wizard's updateSlotsPerDay: trim anchors in
  // the handler (not a useEffect) when the cap comes back down.
  const updateSlotsPerDay = (next: number) => {
    setSlotsPerDay(next);
    const newMax = Math.max(0, next - 1);
    setAnchorIds((anchors) =>
      anchors.length > newMax ? anchors.slice(0, newMax) : anchors,
    );
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const isRemoving = prev.includes(id);
      if (isRemoving) {
        setAnchorIds((anchors) => anchors.filter((a) => a !== id));
        return prev.filter((p) => p !== id);
      }
      return [...prev, id];
    });
  };

  const toggleAnchor = (id: string) => {
    setAnchorIds((prev) => {
      if (prev.includes(id)) return prev.filter((a) => a !== id);
      if (prev.length >= maxAnchors) return prev;
      return [...prev, id];
    });
  };

  const handleSubmit = async (formData: FormData) => {
    setError(null);
    setSubmitting(true);
    formData.set("trainId", trainId);
    formData.set("slotsPerDay", String(slotsPerDay));
    formData.set("prayerTypeIds", selectedIds.join(","));
    formData.set("anchorPrayerTypeIds", anchorIds.join(","));
    try {
      await rebuildTrainSchedule(formData);
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : "Something went wrong rebuilding the schedule.";
      setError(msg);
      setSubmitting(false);
    }
  };

  const growthCopy = {
    from: currentSlotsPerDay,
    to: slotsPerDay,
  };

  return (
    <form action={handleSubmit} className="space-y-5">
      <div className="prayer-card bg-cream-50 border-cream-300 space-y-2">
        {addOnly ? (
          <p className="text-sm text-muted-foreground">
            {interpolate(slotsStrings.bannerAddSlots, growthCopy)}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">{rebuildBanner}</p>
        )}
        {growing && mixChanged ? (
          <p className="text-sm text-muted-foreground">
            {interpolate(slotsStrings.bannerAddSlotsWithRebuild, growthCopy)}
          </p>
        ) : null}
      </div>

      {error && (
        <p
          role="alert"
          className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2"
        >
          {error}
        </p>
      )}

      <div>
        <p
          id="slots-per-day-label"
          className="block text-sm font-medium text-navy-700 mb-2"
        >
          {slotsStrings.label}
        </p>
        <div
          role="group"
          aria-labelledby="slots-per-day-label"
          className="flex flex-wrap gap-3"
        >
          {choices.map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={slotsPerDay === n}
              onClick={() => updateSlotsPerDay(n)}
              className={`px-4 py-2 rounded-lg text-sm font-medium border transition-colors ${
                slotsPerDay === n
                  ? "bg-navy-600 text-white border-navy-600"
                  : "bg-cream-50 text-navy-700 border-border hover:border-navy-300"
              }`}
            >
              {n === currentSlotsPerDay
                ? interpolate(slotsStrings.currentOption, { count: n })
                : n}
            </button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground mt-2">
          {slotsStrings.help}
        </p>
      </div>

      <PrayerTypePicker
        prayerTypes={prayerTypes}
        selectedIds={selectedIds}
        anchorIds={anchorIds}
        slotsPerDay={slotsPerDay}
        onToggleSelected={toggleSelected}
        onToggleAnchor={toggleAnchor}
        prayerCategoryLabels={prayerCategoryLabels}
        strings={pickerStrings}
      />

      <div className="flex items-center justify-end gap-3 pt-4">
        <Link
          href={`/p/${slug}/manage`}
          className="text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          {submitStrings.cancelLink}
        </Link>
        <button
          type="submit"
          disabled={submitting || selectedIds.length === 0}
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-gold-400 text-navy-900 font-semibold hover:bg-gold-300 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {submitting ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              {addOnly ? submitStrings.addingSlots : submitStrings.submitting}
            </>
          ) : addOnly ? (
            submitStrings.addSlotsButton
          ) : (
            submitStrings.submitButton
          )}
        </button>
      </div>
    </form>
  );
}
