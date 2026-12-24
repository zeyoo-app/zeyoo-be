import { Campaign, SocialPlatform } from '@prisma/client';

export const DEFAULT_MIN_VIEWS_PER_CLIP = 5_000;

/** Platforms whose views and captions Zeyoo can read, which a clip's pay depends on. */
export const CLIP_PLATFORMS: readonly SocialPlatform[] = ['TIKTOK', 'INSTAGRAM', 'YOUTUBE', 'X'];

/**
 * Whether clippers send in as many clips as they like, each paid on its own views. Clipping
 * campaigns from before clip terms existed keep one submission per creator.
 */
export function isClipProgramme(
  campaign: Pick<Campaign, 'contentType' | 'rewardType' | 'minViewsPerClip'>,
): boolean {
  return (
    campaign.contentType === 'CLIPPING' &&
    campaign.rewardType === 'PER_VIEW' &&
    campaign.minViewsPerClip !== null
  );
}

export interface ClipTerms {
  contentType: Campaign['contentType'];
  rewardType: Campaign['rewardType'];
  platforms: SocialPlatform[];
  budgetAmount: number | null;
  maxRewardPerCreatorAmount: number | null;
  maxRewardPerClipAmount: number | null;
  startDate: Date;
  endDate: Date;
  postingOpensAt: Date | null;
  postingClosesAt: Date | null;
}

/** What is wrong with a Clipping campaign's terms, or null when they work together. */
export function clipTermsProblem(terms: ClipTerms): string | null {
  if (terms.rewardType !== 'PER_VIEW') return 'Clipping campaigns are paid per 1,000 views.';
  if (terms.platforms.some((platform) => !CLIP_PLATFORMS.includes(platform))) {
    return 'Clipping campaigns run on TikTok, Instagram, YouTube and X, where views can be read automatically.';
  }
  const perClip = terms.maxRewardPerClipAmount;
  const perClipper = terms.maxRewardPerCreatorAmount;
  if (perClip !== null && perClipper !== null && perClip > perClipper) {
    return 'The cap per clip cannot be higher than the cap per clipper.';
  }
  if (perClip !== null && terms.budgetAmount !== null && perClip > terms.budgetAmount) {
    return 'The cap per clip cannot be higher than the budget.';
  }
  const opens = terms.postingOpensAt;
  const closes = terms.postingClosesAt;
  if (opens && closes && closes <= opens) return 'The posting window must end after it starts.';
  if ((opens && opens >= terms.endDate) || (closes && closes <= terms.startDate)) {
    return 'The posting window must be within the campaign.';
  }
  return null;
}
