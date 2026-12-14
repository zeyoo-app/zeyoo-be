import { CampaignOffer, OfferParty } from '@prisma/client';

/** The limits the Client was asked to approve (spec §9). */
export const OUTREACH_RULES = {
  /** New outreach messages (invitations, email invites) per organization per 24 hours. */
  dailyNewOutreachLimit: 50,
  /** Follow-ups to one creator per campaign. */
  maxFollowUps: 2,
  /** Minimum gap between messages to the same creator before a follow-up. */
  followUpGapMs: 72 * 60 * 60 * 1000,
  /** An offer lapses after this long without an answer. */
  offerTtlMs: 5 * 24 * 60 * 60 * 1000,
  /** Rounds in one negotiation: brand offer, creator counter, brand counter. */
  maxRounds: 3,
  /** Counter-offers a creator may make in one negotiation. */
  maxCreatorCounters: 1,
  /** No outreach push from 22:00 until 08:00 in the creator's time zone. */
  quietHoursStart: 22,
  quietHoursEnd: 8,
  /** Used when a creator's app hasn't reported a time zone yet. */
  defaultTimeZone: 'Asia/Riyadh',
  /** Upper bound on posts in one offer, to keep typos out of agreed terms. */
  maxPostCount: 50,
} as const;

export const DAY_MS = 24 * 60 * 60 * 1000;

export type OfferAction = 'ACCEPT' | 'DECLINE' | 'COUNTER';

/** The hour of day (0-23) at `at` in an IANA time zone; falls back on a bad zone. */
export function localHour(at: Date, timeZone: string): number {
  const read = (zone: string): number =>
    Number(
      new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: zone })
        .formatToParts(at)
        .find((part) => part.type === 'hour')?.value ?? '0',
    );
  try {
    return read(timeZone);
  } catch {
    return read(OUTREACH_RULES.defaultTimeZone);
  }
}

/** True between 22:00 and 08:00 where the creator is: outreach pushes wait. */
export function isQuietHours(at: Date, timeZone: string | null | undefined): boolean {
  const hour = localHour(at, timeZone || OUTREACH_RULES.defaultTimeZone);
  return hour >= OUTREACH_RULES.quietHoursStart || hour < OUTREACH_RULES.quietHoursEnd;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Why an action on an offer isn't allowed, or null when it is. */
export function offerActionBlocker(
  offer: Pick<CampaignOffer, 'status' | 'proposedBy' | 'round' | 'expiresAt'>,
  actor: OfferParty,
  action: OfferAction,
  creatorCountersSoFar: number,
  now: Date,
): string | null {
  if (offer.status !== 'PENDING') {
    return 'This offer has already been answered.';
  }
  if (offer.expiresAt.getTime() <= now.getTime()) {
    return 'This offer has expired.';
  }
  if (offer.proposedBy === actor) {
    return 'Wait for the other side to answer your offer.';
  }
  if (action !== 'COUNTER') {
    return null;
  }
  if (offer.round >= OUTREACH_RULES.maxRounds) {
    return 'This is the final round: accept or decline the offer.';
  }
  if (actor === 'CREATOR' && creatorCountersSoFar >= OUTREACH_RULES.maxCreatorCounters) {
    return 'You have already made your counter-offer.';
  }
  return null;
}

/** When the next follow-up may go out, or null when no more are allowed. */
export function nextFollowUpAt(followUpsSent: number, lastMessageAt: Date): Date | null {
  if (followUpsSent >= OUTREACH_RULES.maxFollowUps) {
    return null;
  }
  return new Date(lastMessageAt.getTime() + OUTREACH_RULES.followUpGapMs);
}
