import { isQuietHours, nextFollowUpAt, offerActionBlocker, OUTREACH_RULES } from './outreach-rules';

const NOW = new Date('2026-12-13T12:00:00Z');
const open = (overrides = {}) => ({
  status: 'PENDING' as const,
  proposedBy: 'BRAND' as const,
  round: 1,
  expiresAt: new Date(NOW.getTime() + 1000),
  ...overrides,
});

describe('isQuietHours', () => {
  it.each([
    ['2026-12-13T19:00:00Z', 'Asia/Riyadh', true], // 22:00 in Riyadh
    ['2026-12-13T04:59:00Z', 'Asia/Riyadh', true], // 07:59
    ['2026-12-13T05:00:00Z', 'Asia/Riyadh', false], // 08:00
    ['2026-12-13T18:59:00Z', 'Asia/Riyadh', false], // 21:59
    ['2026-12-13T12:00:00Z', 'America/New_York', true], // 07:00 in New York
    ['2026-12-13T12:00:00Z', 'Asia/Dubai', false], // 16:00 in Dubai
  ])('at %s in %s is quiet: %s', (at, zone, expected) => {
    expect(isQuietHours(new Date(at), zone)).toBe(expected);
  });

  it('uses Riyadh time when the zone is unknown or missing', () => {
    expect(isQuietHours(new Date('2026-12-13T20:00:00Z'), null)).toBe(true);
    expect(isQuietHours(new Date('2026-12-13T10:00:00Z'), 'Not/AZone')).toBe(false);
  });
});

describe('offerActionBlocker', () => {
  it('lets the creator accept, decline or counter the brand offer', () => {
    for (const action of ['ACCEPT', 'DECLINE', 'COUNTER'] as const) {
      expect(offerActionBlocker(open(), 'CREATOR', action, 0, NOW)).toBeNull();
    }
  });

  it('stops a side answering its own offer', () => {
    expect(offerActionBlocker(open(), 'BRAND', 'ACCEPT', 0, NOW)).toMatch(/other side/);
  });

  it('allows the creator only one counter-offer', () => {
    const brandCounter = open({ round: 2 });
    expect(offerActionBlocker(brandCounter, 'CREATOR', 'COUNTER', 1, NOW)).toMatch(/already made/);
  });

  it('allows no counter in the final round', () => {
    const final = open({ round: OUTREACH_RULES.maxRounds });
    expect(offerActionBlocker(final, 'CREATOR', 'COUNTER', 0, NOW)).toMatch(/final round/);
    expect(offerActionBlocker(final, 'CREATOR', 'ACCEPT', 1, NOW)).toBeNull();
  });

  it('lets the brand counter the creator counter in round 2', () => {
    const creatorCounter = open({ round: 2, proposedBy: 'CREATOR' });
    expect(offerActionBlocker(creatorCounter, 'BRAND', 'COUNTER', 1, NOW)).toBeNull();
  });

  it('refuses answers to an expired or answered offer', () => {
    expect(offerActionBlocker(open({ expiresAt: NOW }), 'CREATOR', 'ACCEPT', 0, NOW)).toMatch(
      /expired/,
    );
    expect(offerActionBlocker(open({ status: 'DECLINED' }), 'CREATOR', 'ACCEPT', 0, NOW)).toMatch(
      /already been answered/,
    );
  });
});

describe('nextFollowUpAt', () => {
  it('waits 72 hours after the last message and stops after 2 follow-ups', () => {
    const last = new Date('2026-12-10T09:00:00Z');
    expect(nextFollowUpAt(0, last)).toEqual(new Date('2026-12-13T09:00:00Z'));
    expect(nextFollowUpAt(1, last)).toEqual(new Date('2026-12-13T09:00:00Z'));
    expect(nextFollowUpAt(2, last)).toBeNull();
  });
});
