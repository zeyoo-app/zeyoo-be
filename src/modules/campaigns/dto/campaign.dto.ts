import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const TITLE_MIN = 3;
const TITLE_MAX = 140;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const MAX_PERK_QUANTITY = 10_000;

const platformSchema = z.enum(['TIKTOK', 'INSTAGRAM', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK']);
const visibilitySchema = z.enum(['PUBLIC', 'PRIVATE']);
const rewardTypeSchema = z.enum(['FIXED_PER_ITEM', 'PER_VIEW']);
const contentTypeSchema = z.enum(['UGC', 'CLIPPING']);
const kindSchema = z.enum(['CASH', 'PERK']);

const tagSchema = z.string().trim().min(1).max(100);
const referenceMaterialSchema = z.object({
  name: z.string().trim().min(1).max(200),
  url: z.string().url().max(2048),
});

/** What a Perk campaign gives each approved creator (Perk Details step). */
const perkSchema = z.object({
  /** e.g. "20% off in-store", "Free iced latte". */
  title: z.string().trim().min(2).max(120),
  details: z.string().trim().max(1000).optional(),
  /** How many creators can get the perk. */
  quantity: z.number().int().positive().max(MAX_PERK_QUANTITY),
  /** Last day the voucher can be used. */
  redeemBy: z.coerce.date(),
  /** Views a post needs before the voucher is issued; omit to issue it on approval. */
  minViews: z.number().int().positive().optional(),
});

const campaignFields = z.object({
  kind: kindSchema.default('CASH'),
  title: z.string().min(TITLE_MIN).max(TITLE_MAX),
  description: z.string().min(1).max(5000),
  goals: z.string().max(2000).optional(),
  audience: z.string().max(2000).optional(),
  guidelines: z.string().max(5000).optional(),
  hashtags: z.array(tagSchema).max(30).optional(),
  mentions: z.array(tagSchema).max(30).optional(),
  referenceMaterials: z.array(referenceMaterialSchema).max(10).optional(),
  coverImageUrl: z.string().url().max(2048).optional(),
  // Either `platforms` (preferred) or the legacy single `platform`; the service stores both.
  platform: platformSchema.optional(),
  platforms: z.array(platformSchema).min(1).max(platformSchema.options.length).optional(),
  contentType: contentTypeSchema.default('UGC'),
  categoryId: z.string().uuid().optional(),
  visibility: visibilitySchema.default('PUBLIC'),
  /** Only creators inside one of the campaign's places (set with PUT places) may join. */
  localOnly: z.boolean().optional(),
  /** Defaults to now: the create screens only ask for an end date. */
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date(),
  // Cash terms: required for a CASH campaign, refused on a PERK campaign.
  currencyCode: z
    .string()
    .regex(CURRENCY_PATTERN, 'Must be a 3-letter ISO currency code.')
    .optional(),
  budgetAmount: z.number().int().positive().optional(),
  rewardType: rewardTypeSchema.optional(),
  rewardAmount: z.number().int().positive().optional(),
  maxRewardPerCreatorAmount: z.number().int().positive().optional(),
  // Clip terms: only on a CLIPPING campaign, where each clip is paid on its own views.
  minViewsPerClip: z.number().int().nonnegative().max(10_000_000).optional(),
  maxRewardPerClipAmount: z.number().int().positive().nullish(),
  /** Words every clip's caption must contain, besides the hashtags and mentions. */
  requiredCaption: z.string().trim().max(200).nullish(),
  autoApproveClips: z.boolean().optional(),
  postingOpensAt: z.coerce.date().nullish(),
  postingClosesAt: z.coerce.date().nullish(),
  // Perk terms: required for a PERK campaign, refused on a CASH campaign.
  perk: perkSchema.optional(),
});

type CampaignInput = z.infer<typeof campaignFields>;

/** Fields only a CLIPPING campaign has. */
export const CLIP_TERMS = [
  'minViewsPerClip',
  'maxRewardPerClipAmount',
  'requiredCaption',
  'autoApproveClips',
  'postingOpensAt',
  'postingClosesAt',
] as const;

const CASH_TERMS = ['currencyCode', 'budgetAmount', 'rewardType', 'rewardAmount'] as const;

/** Each kind carries its own terms and never the other's. */
function checkTermsForKind(value: CampaignInput, ctx: z.RefinementCtx): void {
  if (value.kind === 'CASH') {
    for (const field of CASH_TERMS) {
      if (value[field] === undefined) {
        ctx.addIssue({ code: 'custom', path: [field], message: 'Required for a Cash campaign.' });
      }
    }
    if (value.perk) {
      ctx.addIssue({ code: 'custom', path: ['perk'], message: 'Only Perk campaigns have a perk.' });
    }
    if (
      value.maxRewardPerCreatorAmount &&
      value.budgetAmount &&
      value.maxRewardPerCreatorAmount > value.budgetAmount
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxRewardPerCreatorAmount'],
        message: 'The per-creator maximum cannot exceed the total budget.',
      });
    }
    return;
  }
  if (!value.perk) {
    ctx.addIssue({ code: 'custom', path: ['perk'], message: 'Required for a Perk campaign.' });
  }
  for (const field of [...CASH_TERMS, 'maxRewardPerCreatorAmount'] as const) {
    if (value[field] !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: [field],
        message: 'Perk campaigns have no budget or cash reward.',
      });
    }
  }
  if (value.contentType !== 'UGC') {
    ctx.addIssue({
      code: 'custom',
      path: ['contentType'],
      message: 'Perk campaigns are UGC only.',
    });
  }
}

function startOfDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export const createCampaignSchema = campaignFields
  .superRefine(checkTermsForKind)
  .refine((value) => !value.startDate || value.endDate > value.startDate, {
    message: 'endDate must be after startDate.',
    path: ['endDate'],
  })
  .refine((value) => !value.perk || startOfDay(value.perk.redeemBy) >= startOfDay(value.endDate), {
    message: 'The redeem-by date must be on or after the campaign end date.',
    path: ['perk', 'redeemBy'],
  })
  .refine((value) => Boolean(value.platform ?? value.platforms?.length), {
    message: 'Choose at least one platform.',
    path: ['platforms'],
  });

// A campaign's kind is fixed once created. Only content and scheduling fields (and, on
// a live campaign, a narrower set) are editable; the service enforces the status rules
// and re-checks the terms against the campaign's kind.
export const updateCampaignSchema = campaignFields
  .omit({ kind: true, perk: true })
  .partial()
  .extend({ perk: perkSchema.partial().optional() });

export class CreateCampaignDto extends createZodDto(createCampaignSchema) {}
export class UpdateCampaignDto extends createZodDto(updateCampaignSchema) {}

export const discoverQuerySchema = z.object({
  kind: z.enum(['ALL', 'CASH', 'PERK']).default('ALL'),
  sort: z.enum(['NEWEST', 'NEAREST']).default('NEWEST'),
});

export class DiscoverQueryDto extends createZodDto(discoverQuerySchema) {}
