import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const CURRENCY_PATTERN = /^[A-Z]{3}$/;

export const createFundingSchema = z.object({
  amountMinor: z.number().int().positive(),
  // Which client is paying: decides where Stripe's return page sends the brand next.
  client: z.enum(['web', 'app']).default('web'),
});

export const payoutConnectSchema = z.object({
  // Which client opened Stripe onboarding: decides where Stripe sends the creator back.
  client: z.enum(['web', 'app']).default('web'),
});

export const withdrawalSpeedSchema = z.enum(['STANDARD', 'INSTANT']);

export const requestWithdrawalSchema = z.object({
  amountMinor: z.number().int().positive(),
  currencyCode: z.string().regex(CURRENCY_PATTERN, 'Must be a 3-letter ISO currency code.'),
  // INSTANT is paid out without waiting for staff, for a fee; Tier 2 (Trusted) only.
  speed: withdrawalSpeedSchema.default('STANDARD'),
});

export const withdrawalQuoteSchema = z.object({
  amountMinor: z.coerce.number().int().positive(),
  currencyCode: z.string().regex(CURRENCY_PATTERN, 'Must be a 3-letter ISO currency code.'),
  speed: withdrawalSpeedSchema.default('STANDARD'),
});

// Staff record that they checked a creator's Saudi national ID (Nafath) or passport.
export const kycDocumentCheckSchema = z.object({
  documentType: z.enum(['NATIONAL_ID', 'PASSPORT']),
  // GCAM Mawthooq licence number, where the creator has one; null clears it.
  mawthooqLicenceNumber: z.string().trim().max(40).nullable().optional(),
});

// Staff override of one creator's limits, in whole SAR; null restores the tier default.
export const kycLimitOverrideSchema = z.object({
  monthlyLimitSar: z.number().int().min(0).max(10_000_000).nullable(),
  instantDailyLimitSar: z.number().int().min(0).max(10_000_000).nullable(),
  note: z.string().trim().min(3).max(500),
});

export const holdWithdrawalSchema = z.object({
  reason: z.string().min(1).max(500),
});

export class CreateFundingDto extends createZodDto(createFundingSchema) {}
export class RequestWithdrawalDto extends createZodDto(requestWithdrawalSchema) {}
export class HoldWithdrawalDto extends createZodDto(holdWithdrawalSchema) {}
export class WithdrawalQuoteDto extends createZodDto(withdrawalQuoteSchema) {}
export class KycDocumentCheckDto extends createZodDto(kycDocumentCheckSchema) {}
export class KycLimitOverrideDto extends createZodDto(kycLimitOverrideSchema) {}

export class PayoutConnectDto extends createZodDto(payoutConnectSchema) {}

export const walletTopUpSchema = z.object({
  amountMinor: z.number().int().positive(),
  // Which wallet balance to add to; defaults to Zeyoo's default currency (USD).
  currencyCode: z.string().regex(CURRENCY_PATTERN).optional(),
  // Which client opened Stripe Checkout: decides where Stripe sends the brand back.
  client: z.enum(['web', 'app']).default('web'),
});

export class WalletTopUpDto extends createZodDto(walletTopUpSchema) {}

export const walletFundingSchema = z.object({
  amountMinor: z.number().int().positive(),
});

export class WalletFundingDto extends createZodDto(walletFundingSchema) {}

export const budgetTransferSchema = z.object({
  amountMinor: z.number().int().positive(),
  // Another of the brand's Cash campaigns; omit to move the budget back to the wallet.
  toCampaignId: z.string().uuid().optional(),
  reason: z.string().trim().min(3).max(300),
});

export class BudgetTransferDto extends createZodDto(budgetTransferSchema) {}
