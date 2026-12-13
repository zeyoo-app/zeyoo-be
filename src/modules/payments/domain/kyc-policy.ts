/**
 * Withdrawal verification tiers (KYC). Pure rules, no I/O: the service gathers the facts
 * and the configured amounts, and these functions decide the tier, the limits and the fee.
 *
 *   Tier 0 Basic     email and phone verified: can earn, cannot withdraw.
 *   Tier 1 Verified  Stripe Connect onboarding done + Zeyoo identity check approved:
 *                    standard withdrawals up to the Tier 1 monthly limit.
 *   Tier 2 Trusted   Tier 1 + ID document check by staff, account age, approved
 *                    submissions, no open fraud case: higher monthly limit and instant.
 *
 * Every limit is held in SAR minor units (halalas); amounts in other currencies are
 * converted with the configured rate before they are compared.
 */

export type KycTier = 0 | 1 | 2;

export type KycRequirement =
  | 'EMAIL_VERIFIED'
  | 'PHONE_VERIFIED'
  | 'PAYOUT_ACCOUNT_READY'
  | 'IDENTITY_APPROVED'
  | 'ID_DOCUMENT_CHECKED'
  | 'ACCOUNT_AGE'
  | 'APPROVED_SUBMISSIONS'
  | 'NO_OPEN_FRAUD_CASE';

export interface KycFacts {
  emailVerified: boolean;
  phoneVerified: boolean;
  payoutAccountReady: boolean;
  identityApproved: boolean;
  idDocumentChecked: boolean;
  accountAgeDays: number;
  approvedSubmissions: number;
  hasOpenFraudCase: boolean;
}

export interface KycConfig {
  tier1MonthlyLimitSar: number; // minor units
  tier2MonthlyLimitSar: number; // minor units
  instantDailyLimitSar: number; // minor units
  instantFeeBps: number;
  instantFeeMinSar: number; // minor units
  tier2MinAccountDays: number;
  tier2MinApprovedSubmissions: number;
  /** SAR per one unit of each currency; all supported currencies have two decimals. */
  ratesToSar: Readonly<Record<string, number>>;
}

export interface KycOverride {
  monthlyLimitSar: number | null;
  instantDailyLimitSar: number | null;
}

export interface KycLimits {
  canWithdraw: boolean;
  instantAllowed: boolean;
  monthlyLimitSar: number;
  instantDailyLimitSar: number;
  /** True when a staff override raised (or lowered) a limit. */
  overridden: boolean;
}

export const TIER1_REQUIREMENTS: readonly KycRequirement[] = [
  'EMAIL_VERIFIED',
  'PHONE_VERIFIED',
  'PAYOUT_ACCOUNT_READY',
  'IDENTITY_APPROVED',
];

export const TIER2_REQUIREMENTS: readonly KycRequirement[] = [
  ...TIER1_REQUIREMENTS,
  'ID_DOCUMENT_CHECKED',
  'ACCOUNT_AGE',
  'APPROVED_SUBMISSIONS',
  'NO_OPEN_FRAUD_CASE',
];

export function requirementMet(
  requirement: KycRequirement,
  facts: KycFacts,
  config: KycConfig,
): boolean {
  switch (requirement) {
    case 'EMAIL_VERIFIED':
      return facts.emailVerified;
    case 'PHONE_VERIFIED':
      return facts.phoneVerified;
    case 'PAYOUT_ACCOUNT_READY':
      return facts.payoutAccountReady;
    case 'IDENTITY_APPROVED':
      return facts.identityApproved;
    case 'ID_DOCUMENT_CHECKED':
      return facts.idDocumentChecked;
    case 'ACCOUNT_AGE':
      return facts.accountAgeDays >= config.tier2MinAccountDays;
    case 'APPROVED_SUBMISSIONS':
      return facts.approvedSubmissions >= config.tier2MinApprovedSubmissions;
    case 'NO_OPEN_FRAUD_CASE':
      return !facts.hasOpenFraudCase;
  }
}

export function computeTier(facts: KycFacts, config: KycConfig): KycTier {
  const all = (list: readonly KycRequirement[]): boolean =>
    list.every((requirement) => requirementMet(requirement, facts, config));
  if (all(TIER2_REQUIREMENTS)) return 2;
  if (all(TIER1_REQUIREMENTS)) return 1;
  return 0;
}

/** What the creator still needs for the next tier; empty at Tier 2. */
export function missingForNextTier(
  tier: KycTier,
  facts: KycFacts,
  config: KycConfig,
): KycRequirement[] {
  const next = tier === 0 ? TIER1_REQUIREMENTS : tier === 1 ? TIER2_REQUIREMENTS : [];
  return next.filter((requirement) => !requirementMet(requirement, facts, config));
}

export function limitsFor(
  tier: KycTier,
  override: KycOverride | null,
  config: KycConfig,
): KycLimits {
  const tierMonthly =
    tier === 2 ? config.tier2MonthlyLimitSar : tier === 1 ? config.tier1MonthlyLimitSar : 0;
  const tierInstant = tier === 2 ? config.instantDailyLimitSar : 0;
  const canWithdraw = tier >= 1;
  // An override changes how much an eligible creator may move; it never unlocks
  // withdrawals at Tier 0 or instant below Tier 2.
  const monthly = canWithdraw ? (override?.monthlyLimitSar ?? tierMonthly) : 0;
  const instant = tier === 2 ? (override?.instantDailyLimitSar ?? tierInstant) : 0;
  return {
    canWithdraw,
    instantAllowed: tier === 2,
    monthlyLimitSar: monthly,
    instantDailyLimitSar: instant,
    overridden:
      canWithdraw &&
      ((override?.monthlyLimitSar ?? null) !== null ||
        (tier === 2 && (override?.instantDailyLimitSar ?? null) !== null)),
  };
}

export function rateToSar(currencyCode: string, config: KycConfig): number {
  const rate = config.ratesToSar[currencyCode];
  if (rate === undefined || !(rate > 0)) {
    throw new Error(`No SAR rate configured for ${currencyCode}.`);
  }
  return rate;
}

/** Converts an amount to SAR minor units, rounding up so limits are never under-counted. */
export function toSarMinor(amountMinor: number, currencyCode: string, config: KycConfig): number {
  return Math.ceil(amountMinor * rateToSar(currencyCode, config) - 1e-9);
}

/** Converts SAR minor units into another currency, rounding down (what is safely left). */
export function fromSarMinor(sarMinor: number, currencyCode: string, config: KycConfig): number {
  return Math.floor(sarMinor / rateToSar(currencyCode, config) + 1e-9);
}

/**
 * The instant withdrawal fee in the withdrawal's own currency: a percentage of the
 * amount, never below the SAR floor converted into that currency. Always rounded up.
 */
export function instantFeeMinor(
  amountMinor: number,
  currencyCode: string,
  config: KycConfig,
): number {
  const percentage = Math.ceil((amountMinor * config.instantFeeBps) / 10_000 - 1e-9);
  const floor = Math.ceil(config.instantFeeMinSar / rateToSar(currencyCode, config) - 1e-9);
  return Math.max(percentage, floor);
}

/** Parses "USD:3.75,SAR:1" into a rate table. */
export function parseRates(raw: string): Record<string, number> {
  const rates: Record<string, number> = {};
  for (const pair of raw.split(',')) {
    const [code, value] = pair.split(':').map((part) => part.trim());
    if (!code || !value) continue;
    const rate = Number(value);
    if (Number.isFinite(rate) && rate > 0) rates[code.toUpperCase()] = rate;
  }
  return rates;
}
