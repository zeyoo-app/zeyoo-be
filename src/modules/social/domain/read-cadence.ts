const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * How often a post is read as it ages, and when its counted views freeze (spec §7).
 * A post is read hourly while views move fastest, then less often.
 */
export const READ_CADENCE = {
  hourlyUntilMs: 48 * HOUR_MS,
  hourlyEveryMs: HOUR_MS,
  sixHourlyUntilMs: 14 * DAY_MS,
  sixHourlyEveryMs: 6 * HOUR_MS,
  dailyEveryMs: DAY_MS,
  /** Counted views freeze this long after posting (or earlier, when the campaign closes). */
  freezeAfterMs: 30 * DAY_MS,
} as const;

/** When a post's counted views stop changing on their own. */
export function freezeAt(postedAt: Date): Date {
  return new Date(postedAt.getTime() + READ_CADENCE.freezeAfterMs);
}

/** Whether a post's counted views are due to freeze by `now`. */
export function isDueToFreeze(postedAt: Date, now: Date): boolean {
  return now.getTime() >= freezeAt(postedAt).getTime();
}

/** When to read a post next, given when it was posted and when it was just read. */
export function nextReadAt(postedAt: Date, readAt: Date): Date {
  const age = readAt.getTime() - postedAt.getTime();
  const every =
    age < READ_CADENCE.hourlyUntilMs
      ? READ_CADENCE.hourlyEveryMs
      : age < READ_CADENCE.sixHourlyUntilMs
        ? READ_CADENCE.sixHourlyEveryMs
        : READ_CADENCE.dailyEveryMs;
  return new Date(readAt.getTime() + every);
}
