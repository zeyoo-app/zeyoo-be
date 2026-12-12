import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

/** Up to 30%: a fee above that is almost certainly a typo for a smaller number. */
const feeBps = z.number().int().min(0).max(3_000);
const delayDays = z.number().int().min(0).max(90);

export const updatePlatformSettingsSchema = z
  .object({
    cashFeeBps: feeBps.optional(),
    riskDelayLowDays: delayDays.optional(),
    riskDelayMediumDays: delayDays.optional(),
    riskDelayHighDays: delayDays.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Change at least one setting.');

export const setFeeOverrideSchema = z.object({
  cashFeeBps: feeBps,
  reason: z.string().trim().min(3).max(300),
});

export class UpdatePlatformSettingsDto extends createZodDto(updatePlatformSettingsSchema) {}
export class SetFeeOverrideDto extends createZodDto(setFeeOverrideSchema) {}
