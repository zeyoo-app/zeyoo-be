const DAY_MS = 24 * 60 * 60 * 1000;

/** Days a creator has, from tapping Participate, to submit their first post. */
export const JOIN_WINDOW_DAYS = 7;

/** Days a creator has, from the company's change request, to resubmit. */
export const RESUBMIT_WINDOW_DAYS = 3;

/** A creator whose hold lapsed may join the same campaign once more: two holds in all. */
export const MAX_JOIN_ATTEMPTS = 2;

/** How long before a deadline the creator is reminded. */
export const REMINDER_BEFORE_MS = DAY_MS;

/** A redeemed voucher's proof screen can be reopened for this long (a double tap, a reload). */
export const REDEEM_PROOF_WINDOW_MS = 15 * 60 * 1000;

export function joinDeadline(from: Date): Date {
  return new Date(from.getTime() + JOIN_WINDOW_DAYS * DAY_MS);
}

export function resubmitDeadline(from: Date): Date {
  return new Date(from.getTime() + RESUBMIT_WINDOW_DAYS * DAY_MS);
}

/** Whole days left before a deadline, rounded up (a deadline later today is "1 day left"). */
export function daysLeft(deadline: Date | null, now: Date = new Date()): number | null {
  if (!deadline) return null;
  return Math.max(0, Math.ceil((deadline.getTime() - now.getTime()) / DAY_MS));
}

/** A participation whose spot counts against the campaign's quantity. */
export const ACTIVE_STATUSES = [
  'HOLDING',
  'SUBMITTED',
  'NEEDS_CHANGES',
  'AWAITING_VIEWS',
  'REWARDED',
] as const;
