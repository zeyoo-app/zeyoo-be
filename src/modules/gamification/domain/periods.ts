/** Zeyoo's weeks and months follow Riyadh time (UTC+3, no daylight saving). */
const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const WEEK_MS = 7 * DAY_MS;

export type Period = 'WEEKLY' | 'MONTHLY';

export interface PeriodWindow {
  start: Date;
  /** Exclusive. */
  end: Date;
}

function riyadhMidnight(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month, day) - RIYADH_OFFSET_MS);
}

/** Midnight in Riyadh on the Sunday that starts the week `at` falls in. */
export function weekStart(at: Date): Date {
  const local = new Date(at.getTime() + RIYADH_OFFSET_MS);
  return riyadhMidnight(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate() - local.getUTCDay(),
  );
}

/** The week or month `at` falls in. */
export function periodWindow(period: Period, at: Date): PeriodWindow {
  if (period === 'WEEKLY') {
    const start = weekStart(at);
    return { start, end: new Date(start.getTime() + WEEK_MS) };
  }
  const local = new Date(at.getTime() + RIYADH_OFFSET_MS);
  const [year, month] = [local.getUTCFullYear(), local.getUTCMonth()];
  return { start: riyadhMidnight(year, month, 1), end: riyadhMidnight(year, month + 1, 1) };
}

/** The week or month just before the one `at` falls in. */
export function previousWindow(period: Period, at: Date): PeriodWindow {
  return periodWindow(period, new Date(periodWindow(period, at).start.getTime() - 1));
}
