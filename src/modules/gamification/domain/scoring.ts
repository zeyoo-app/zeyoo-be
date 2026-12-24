import { XpSource } from '@prisma/client';
import { WEEK_MS, weekStart } from './periods';

/** Points for each verified activity (the agreed gamification rules). */
export const XP_RULES = {
  submissionApproved: 100,
  cleanApproval: 25,
  perThousandViews: 10,
  maxViewStepsPerSubmission: 50,
  voucherRedeemed: 30,
  identityVerified: 200,
  socialConnected: 50,
  streakPerWeek: 50,
  streakMaxWeeks: 4,
} as const;

/** An approved post, as the scoring rules see it. */
export interface ScoredSubmission {
  id: string;
  campaignId: string;
  categoryId: string | null;
  approvedAt: Date;
  /** The brand never asked for changes before approving. */
  clean: boolean;
  /** Another of the creator's clips in the campaign; only its views score, not its approval. */
  extraClip?: boolean;
  /** Counted views read from the platform; typed-in views are never passed here. */
  verifiedViews: number;
  /** When those views were last read. */
  viewsReadAt: Date | null;
  /** Fraud was confirmed or a dispute about it was lost: it earns nothing. */
  void: boolean;
}

export interface CreatorActivity {
  userId: string;
  submissions: ScoredSubmission[];
  vouchers: {
    id: string;
    campaignId: string;
    categoryId: string | null;
    redeemedAt: Date;
    void: boolean;
  }[];
  identityVerifiedAt: Date | null;
  socialAccounts: { platform: string; connectedAt: Date }[];
}

export interface XpAward {
  source: XpSource;
  referenceId: string;
  points: number;
  earnedAt: Date;
  campaignId?: string;
  submissionId?: string;
  categoryId?: string | null;
}

export interface Streak {
  weeks: number;
  /** Sunday of the streak's latest week; null without a streak. */
  weekStart: Date | null;
}

/** Everything the creator's activity earns. The same activity always gives the same rows. */
export function xpAwardsFor(activity: CreatorActivity): XpAward[] {
  const awards: XpAward[] = [];
  const valid = activity.submissions.filter((submission) => !submission.void);
  for (const submission of valid) {
    const about = {
      referenceId: submission.id,
      campaignId: submission.campaignId,
      submissionId: submission.id,
      categoryId: submission.categoryId,
    };
    if (!submission.extraClip) {
      awards.push({
        ...about,
        source: 'SUBMISSION_APPROVED',
        points: XP_RULES.submissionApproved,
        earnedAt: submission.approvedAt,
      });
    }
    if (submission.clean && !submission.extraClip) {
      awards.push({
        ...about,
        source: 'CLEAN_APPROVAL',
        points: XP_RULES.cleanApproval,
        earnedAt: submission.approvedAt,
      });
    }
    const steps = Math.min(
      Math.floor(submission.verifiedViews / 1_000),
      XP_RULES.maxViewStepsPerSubmission,
    );
    for (let step = 1; step <= steps; step += 1) {
      awards.push({
        ...about,
        source: 'VERIFIED_VIEWS',
        referenceId: `${submission.id}:${step}`,
        points: XP_RULES.perThousandViews,
        earnedAt: later(submission.viewsReadAt, submission.approvedAt),
      });
    }
  }
  for (const voucher of activity.vouchers.filter((candidate) => !candidate.void)) {
    awards.push({
      source: 'VOUCHER_REDEEMED',
      referenceId: voucher.id,
      points: XP_RULES.voucherRedeemed,
      earnedAt: voucher.redeemedAt,
      campaignId: voucher.campaignId,
      categoryId: voucher.categoryId,
    });
  }
  if (activity.identityVerifiedAt) {
    awards.push({
      source: 'IDENTITY_VERIFIED',
      referenceId: activity.userId,
      points: XP_RULES.identityVerified,
      earnedAt: activity.identityVerifiedAt,
    });
  }
  for (const account of activity.socialAccounts) {
    awards.push({
      source: 'SOCIAL_CONNECTED',
      referenceId: `${activity.userId}:${account.platform}`,
      points: XP_RULES.socialConnected,
      earnedAt: account.connectedAt,
    });
  }
  for (const week of streakWeeks(valid)) {
    awards.push({
      source: 'WEEKLY_STREAK',
      referenceId: `${activity.userId}:${week.start.toISOString().slice(0, 10)}`,
      points: Math.min(week.length, XP_RULES.streakMaxWeeks) * XP_RULES.streakPerWeek,
      earnedAt: week.firstApprovalAt,
    });
  }
  return awards;
}

/** The streak running now: it is lost once a whole week passes without an approval. */
export function currentStreak(activity: CreatorActivity, now: Date): Streak {
  const latest = streakWeeks(activity.submissions.filter((submission) => !submission.void)).pop();
  if (!latest || weekStart(now).getTime() - latest.start.getTime() > WEEK_MS) {
    return { weeks: 0, weekStart: null };
  }
  return { weeks: latest.length, weekStart: latest.start };
}

/** What automatic badges count. */
export interface BadgeFacts {
  APPROVED_POSTS: number;
  VERIFIED_VIEWS: number;
  CLEAN_APPROVALS_IN_A_ROW: number;
  VOUCHERS_REDEEMED: number;
  IDENTITY_VERIFIED: number;
}

export function badgeFacts(activity: CreatorActivity): BadgeFacts {
  const valid = activity.submissions
    .filter((submission) => !submission.void)
    .sort((a, b) => a.approvedAt.getTime() - b.approvedAt.getTime());
  let run = 0;
  let longest = 0;
  for (const submission of valid) {
    run = submission.clean ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return {
    APPROVED_POSTS: valid.length,
    VERIFIED_VIEWS: valid.reduce((total, submission) => total + submission.verifiedViews, 0),
    CLEAN_APPROVALS_IN_A_ROW: longest,
    VOUCHERS_REDEEMED: activity.vouchers.filter((voucher) => !voucher.void).length,
    IDENTITY_VERIFIED: activity.identityVerifiedAt ? 1 : 0,
  };
}

/** Each week with an approval, oldest first, and how long the streak is by then. */
function streakWeeks(
  submissions: ScoredSubmission[],
): { start: Date; length: number; firstApprovalAt: Date }[] {
  const firstByWeek = new Map<number, Date>();
  for (const { approvedAt } of submissions) {
    const start = weekStart(approvedAt).getTime();
    const first = firstByWeek.get(start);
    if (!first || approvedAt < first) firstByWeek.set(start, approvedAt);
  }
  let previous: number | null = null;
  let length = 0;
  return [...firstByWeek.entries()]
    .sort(([a], [b]) => a - b)
    .map(([start, firstApprovalAt]) => {
      length = previous !== null && start - previous === WEEK_MS ? length + 1 : 1;
      previous = start;
      return { start: new Date(start), length, firstApprovalAt };
    });
}

function later(first: Date | null, second: Date): Date {
  return first && first > second ? first : second;
}
