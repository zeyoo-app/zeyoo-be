import { levelForXp, nextLevel } from './levels';
import { periodWindow, previousWindow, weekStart } from './periods';
import { rankScores, splitPrizes } from './ranking';
import {
  badgeFacts,
  CreatorActivity,
  currentStreak,
  ScoredSubmission,
  xpAwardsFor,
} from './scoring';

const post = (id: string, approvedAt: string, extra: Partial<ScoredSubmission> = {}) => ({
  id,
  campaignId: `c-${id}`,
  categoryId: null,
  approvedAt: new Date(approvedAt),
  clean: false,
  verifiedViews: 0,
  viewsReadAt: null,
  void: false,
  ...extra,
});

const activity = (extra: Partial<CreatorActivity> = {}): CreatorActivity => ({
  userId: 'u1',
  submissions: [],
  vouchers: [],
  identityVerifiedAt: null,
  socialAccounts: [],
  ...extra,
});

const pointsFrom = (source: string, of: CreatorActivity): number =>
  xpAwardsFor(of)
    .filter((award) => award.source === source)
    .reduce((total, award) => total + award.points, 0);

describe('XP rules', () => {
  it('gives 100 for an approval and 25 more when nothing had to change', () => {
    const given = activity({
      submissions: [
        post('a', '2026-12-01T10:00:00Z', { clean: true }),
        post('b', '2026-12-01T11:00:00Z'),
      ],
    });
    expect(pointsFrom('SUBMISSION_APPROVED', given)).toBe(200);
    expect(pointsFrom('CLEAN_APPROVAL', given)).toBe(25);
  });

  it.each([
    [999, 0],
    [1_000, 10],
    [12_345, 120],
    [50_000, 500],
    [9_000_000, 500],
  ])('gives %i verified views %i XP', (verifiedViews, xp) => {
    const given = activity({ submissions: [post('a', '2026-12-01T10:00:00Z', { verifiedViews })] });
    expect(pointsFrom('VERIFIED_VIEWS', given)).toBe(xp);
  });

  it('scores vouchers, identity and social accounts', () => {
    const at = new Date('2026-12-01T10:00:00Z');
    const given = activity({
      identityVerifiedAt: at,
      socialAccounts: [
        { platform: 'TIKTOK', connectedAt: at },
        { platform: 'YOUTUBE', connectedAt: at },
      ],
      vouchers: [{ id: 'v', campaignId: 'c', categoryId: null, redeemedAt: at, void: false }],
    });
    expect(xpAwardsFor(given).reduce((total, award) => total + award.points, 0)).toBe(330);
  });

  it('grows the weekly streak to 200 and holds it there, restarting after a gap', () => {
    const weeks = ['12-06', '12-13', '12-20', '12-27'].map((day) => `2026-${day}T10:00:00Z`);
    const submissions = [...weeks, '2027-01-03T10:00:00Z', '2027-01-24T10:00:00Z'].map(
      (approvedAt, index) => post(`s${index}`, approvedAt),
    );
    const streak = xpAwardsFor(activity({ submissions }))
      .filter((award) => award.source === 'WEEKLY_STREAK')
      .map((award) => award.points);
    expect(streak).toEqual([50, 100, 150, 200, 200, 50]);
  });

  it('gives nothing for a post found to be fraud', () => {
    const given = activity({
      submissions: [
        post('a', '2026-12-01T10:00:00Z', { clean: true, verifiedViews: 9_000, void: true }),
      ],
    });
    expect(xpAwardsFor(given)).toEqual([]);
  });

  it('never scores the same thing under two references', () => {
    const given = activity({
      submissions: [post('a', '2026-12-01T10:00:00Z', { clean: true, verifiedViews: 70_000 })],
    });
    const keys = xpAwardsFor(given).map((award) => `${award.source}:${award.referenceId}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('streak', () => {
  const given = activity({
    submissions: [post('a', '2026-12-08T10:00:00Z'), post('b', '2026-12-15T10:00:00Z')],
  });
  it('is still running the week after the last approval', () => {
    expect(currentStreak(given, new Date('2026-12-24T10:00:00Z')).weeks).toBe(2);
  });
  it('is lost after a whole week without one', () => {
    expect(currentStreak(given, new Date('2026-12-28T10:00:00Z')).weeks).toBe(0);
  });
});

describe('badge facts', () => {
  it('counts the longest clean run and ignores void posts', () => {
    const submissions = [true, true, false, true, true, true].map((clean, index) =>
      post(`s${index}`, `2026-12-0${index + 1}T10:00:00Z`, { clean, verifiedViews: 1_000 }),
    );
    submissions.push(post('x', '2026-12-09T10:00:00Z', { void: true, verifiedViews: 1_000_000 }));
    expect(badgeFacts(activity({ submissions }))).toMatchObject({
      APPROVED_POSTS: 6,
      VERIFIED_VIEWS: 6_000,
      CLEAN_APPROVALS_IN_A_ROW: 3,
    });
  });
});

describe('levels', () => {
  it.each([
    [0, 'STARTER'],
    [999, 'STARTER'],
    [1_000, 'RISING'],
    [5_000, 'PRO'],
    [15_000, 'ELITE'],
    [40_000, 'ICON'],
    [-50, 'STARTER'],
  ])('%i XP is %s', (xp, level) => expect(levelForXp(xp)).toBe(level));

  it('has nothing above Icon', () => {
    expect(nextLevel('ELITE')).toEqual({ level: 'ICON', xp: 40_000 });
    expect(nextLevel('ICON')).toBeNull();
  });
});

describe('periods in Riyadh time', () => {
  it('starts weeks on Sunday at midnight in Riyadh', () => {
    // Saturday 23:30 and Sunday 00:30 in Riyadh.
    expect(weekStart(new Date('2026-12-19T20:30:00Z')).toISOString()).toBe(
      '2026-12-12T21:00:00.000Z',
    );
    expect(weekStart(new Date('2026-12-19T21:30:00Z')).toISOString()).toBe(
      '2026-12-19T21:00:00.000Z',
    );
  });

  it('gives whole months, and the one before', () => {
    const at = new Date('2026-12-31T22:00:00Z');
    expect(periodWindow('MONTHLY', at).start.toISOString()).toBe('2026-12-31T21:00:00.000Z');
    expect(previousWindow('MONTHLY', at).start.toISOString()).toBe('2026-11-30T21:00:00.000Z');
  });
});

describe('ranking and prizes', () => {
  it('breaks ties by who got there first', () => {
    const ranked = rankScores([
      { userId: 'late', score: 10, reachedAt: new Date(2) },
      { userId: 'early', score: 10, reachedAt: new Date(1) },
      { userId: 'top', score: 11, reachedAt: new Date(3) },
    ]);
    expect(ranked.map((entry) => entry.userId)).toEqual(['top', 'early', 'late']);
  });

  it('splits 50/30/20, gives the odd cents to first place and keeps empty shares', () => {
    expect(splitPrizes(100_000, [5000, 3000, 2000], 3)).toEqual([50_000, 30_000, 20_000]);
    expect(splitPrizes(1_001, [5000, 3000, 2000], 3)).toEqual([501, 300, 200]);
    expect(splitPrizes(100_000, [5000, 3000, 2000], 1)).toEqual([50_000]);
    expect(splitPrizes(100_000, [5000, 3000, 2000], 0)).toEqual([]);
  });
});
