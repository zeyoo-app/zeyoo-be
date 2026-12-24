import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const BASIS_POINTS = 10_000;
const MAX_PLACES = 10;
const MAX_WINNERS = 100;

const countrySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, 'Must be a 2-letter country code.');

/** Shares of the prize pool, best place first, in basis points (5000 = 50%). */
const splitSchema = z
  .array(z.number().int().positive().max(BASIS_POINTS))
  .min(1)
  .max(MAX_PLACES)
  .refine((split) => split.reduce((sum, bps) => sum + bps, 0) === BASIS_POINTS, {
    message: 'The prize shares must add up to 100%.',
  })
  .refine((split) => split.every((bps, index) => index === 0 || bps <= split[index - 1]), {
    message: 'A lower place cannot win more than a higher one.',
  })
  .default([5000, 3000, 2000]);

export const campaignChallengeSchema = z.object({
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().max(1000).optional(),
  /** Prize money in minor units, paid in with the budget. */
  prizePoolAmount: z.number().int().min(100),
  prizeSplitBps: splitSchema,
  /** Verified views a creator needs before they can place. */
  minViews: z.number().int().min(1).max(100_000_000).default(1_000),
  /** Defaults to the campaign's end date. */
  endsAt: z.coerce.date().optional(),
});

export const platformChallengeSchema = z
  .object({
    titleEn: z.string().trim().min(3).max(120),
    titleAr: z.string().trim().min(3).max(120),
    descriptionEn: z.string().trim().max(1000).default(''),
    descriptionAr: z.string().trim().max(1000).default(''),
    startsAt: z.coerce.date(),
    endsAt: z.coerce.date(),
    country: countrySchema.optional(),
    categoryId: z.string().uuid().optional(),
    /** Everyone with this many approved posts in the window wins. */
    targetPosts: z.number().int().positive().max(100).optional(),
    /** The top this many on the board win. */
    winnerCount: z.number().int().positive().max(MAX_WINNERS).optional(),
    badgeId: z.string().uuid().optional(),
    prizeXp: z.number().int().min(0).max(10_000).default(0),
    /** Cash funded by Zeyoo, in minor units. */
    prizePoolAmount: z.number().int().min(0).default(0),
    prizeSplitBps: splitSchema,
    currencyCode: z.string().trim().length(3).optional(),
  })
  .refine((value) => value.endsAt > value.startsAt, {
    message: 'The end must be after the start.',
    path: ['endsAt'],
  })
  .refine((value) => value.targetPosts || value.winnerCount || value.prizePoolAmount > 0, {
    message: 'Say who wins: a number of posts to reach, or how many top places.',
    path: ['winnerCount'],
  })
  .refine((value) => value.badgeId || value.prizeXp > 0 || value.prizePoolAmount > 0, {
    message: 'Add a prize: a badge, XP or cash.',
    path: ['prizeXp'],
  });

export const leaderboardQuerySchema = z.object({
  period: z.enum(['WEEKLY', 'MONTHLY']).default('WEEKLY'),
  country: countrySchema.optional(),
  categoryId: z.string().uuid().optional(),
});

const badgeFields = z.object({
  nameEn: z.string().trim().min(2).max(60),
  nameAr: z.string().trim().min(2).max(60),
  descriptionEn: z.string().trim().min(2).max(200),
  descriptionAr: z.string().trim().min(2).max(200),
  icon: z.enum([
    'sparkles',
    'shield',
    'trophy',
    'eye',
    'rocket',
    'check',
    'pin',
    'star',
    'heart',
    'flame',
    'crown',
    'gift',
  ]),
  /** What earns it. MANUAL badges are given by staff or won in a challenge. */
  rule: z.enum([
    'APPROVED_POSTS',
    'VERIFIED_VIEWS',
    'CLEAN_APPROVALS_IN_A_ROW',
    'VOUCHERS_REDEEMED',
    'IDENTITY_VERIFIED',
    'MANUAL',
  ]),
  threshold: z.number().int().positive().max(1_000_000_000).default(1),
});

export const createBadgeSchema = badgeFields;
/** What earns a badge is fixed once it exists, so nobody loses one they earned. */
export const updateBadgeSchema = badgeFields
  .omit({ rule: true, threshold: true })
  .partial()
  .extend({ active: z.boolean().optional() });

export const programReplySchema = z.object({ join: z.boolean() });

export class CampaignChallengeDto extends createZodDto(campaignChallengeSchema) {}
export class PlatformChallengeDto extends createZodDto(platformChallengeSchema) {}
export class LeaderboardQueryDto extends createZodDto(leaderboardQuerySchema) {}
export class CreateBadgeDto extends createZodDto(createBadgeSchema) {}
export class UpdateBadgeDto extends createZodDto(updateBadgeSchema) {}
export class ProgramReplyDto extends createZodDto(programReplySchema) {}
