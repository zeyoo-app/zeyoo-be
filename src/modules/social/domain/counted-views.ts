import { ViewExclusionReason } from '@prisma/client';

/**
 * Starting thresholds for counted views (spec §7). To be tuned on real data after
 * launch, so they live here rather than inline.
 */
export const COUNTED_VIEWS_RULES = {
  /** Payable views stop at reach × this: normal rewatching, not a small group looping. */
  repeatViewCapPerReach: 1.5,
} as const;

/** What a platform told us about one read of a post, beyond the raw count. */
export interface ViewSignals {
  views: number;
  /** Unique accounts reached; null when the platform does not report it. */
  reach?: number | null;
  /** Views from ads or boosting; null when the platform does not split them. */
  paidViews?: number | null;
}

export interface ViewExclusion {
  reason: ViewExclusionReason;
  views: number;
}

export interface CountedViews {
  countedViews: number;
  exclusions: ViewExclusion[];
}

/**
 * Works out how many of a post's views are payable: paid views come out first, then
 * whatever is left above reach × 1.5. A signal the platform does not give is skipped,
 * never treated as zero.
 */
export function countViews(signals: ViewSignals): CountedViews {
  const exclusions: ViewExclusion[] = [];
  let counted = signals.views;

  if (signals.paidViews !== null && signals.paidViews !== undefined && signals.paidViews > 0) {
    const paid = Math.min(signals.paidViews, counted);
    exclusions.push({ reason: 'PAID_VIEWS', views: paid });
    counted -= paid;
  }

  if (signals.reach !== null && signals.reach !== undefined) {
    const cap = Math.floor(signals.reach * COUNTED_VIEWS_RULES.repeatViewCapPerReach);
    if (counted > cap) {
      exclusions.push({ reason: 'REPEAT_VIEWERS', views: counted - cap });
      counted = cap;
    }
  }

  return { countedViews: counted, exclusions };
}
