import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { BRAND_NOTE_MAX_LENGTH } from '../outreach/contact-filter';
import { OUTREACH_RULES } from '../outreach/outreach-rules';

// An offer's answer. A counter names the new terms: a different rate, a different
// number of posts, or both.
export const respondToOfferSchema = z
  .object({
    action: z.enum(['ACCEPT', 'DECLINE', 'COUNTER']),
    rewardAmount: z.number().int().nonnegative().optional(),
    postCount: z.number().int().min(1).max(OUTREACH_RULES.maxPostCount).optional(),
  })
  .refine(
    (value) =>
      value.action !== 'COUNTER' ||
      value.rewardAmount !== undefined ||
      value.postCount !== undefined,
    { message: 'A counter-offer needs a rate or a number of posts.', path: ['rewardAmount'] },
  );

export class RespondToOfferDto extends createZodDto(respondToOfferSchema) {}

export const updateOutreachPreferencesSchema = z.object({
  receiveBrandOffers: z.boolean().optional(),
  // IANA time zone from the device, e.g. "Asia/Riyadh".
  timeZone: z.string().min(1).max(64).optional(),
  locale: z.enum(['en', 'ar']).optional(),
});

export class UpdateOutreachPreferencesDto extends createZodDto(updateOutreachPreferencesSchema) {}

export const muteBrandSchema = z.object({
  organizationId: z.string().uuid(),
});

export class MuteBrandDto extends createZodDto(muteBrandSchema) {}

export const brandNoteSchema = z
  .string()
  .trim()
  .max(BRAND_NOTE_MAX_LENGTH, `Keep the note to ${BRAND_NOTE_MAX_LENGTH} characters.`);
