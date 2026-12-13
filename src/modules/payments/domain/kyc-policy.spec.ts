import {
  KycConfig,
  KycFacts,
  computeTier,
  fromSarMinor,
  instantFeeMinor,
  limitsFor,
  missingForNextTier,
  parseRates,
  toSarMinor,
} from './kyc-policy';

const config: KycConfig = {
  tier1MonthlyLimitSar: 1_000_000,
  tier2MonthlyLimitSar: 5_000_000,
  instantDailyLimitSar: 500_000,
  instantFeeBps: 150,
  instantFeeMinSar: 500,
  tier2MinAccountDays: 30,
  tier2MinApprovedSubmissions: 3,
  ratesToSar: { SAR: 1, USD: 3.75 },
};

const trusted: KycFacts = {
  emailVerified: true,
  phoneVerified: true,
  payoutAccountReady: true,
  identityApproved: true,
  idDocumentChecked: true,
  accountAgeDays: 45,
  approvedSubmissions: 4,
  hasOpenFraudCase: false,
};

describe('KYC tiers', () => {
  it('is Basic with only email and phone verified', () => {
    const facts = { ...trusted, payoutAccountReady: false, identityApproved: false };
    expect(computeTier(facts, config)).toBe(0);
    expect(missingForNextTier(0, facts, config)).toEqual([
      'PAYOUT_ACCOUNT_READY',
      'IDENTITY_APPROVED',
    ]);
  });

  it('is Verified with payout setup and identity approved', () => {
    const facts = { ...trusted, idDocumentChecked: false, accountAgeDays: 10 };
    expect(computeTier(facts, config)).toBe(1);
    expect(missingForNextTier(1, facts, config)).toEqual(['ID_DOCUMENT_CHECKED', 'ACCOUNT_AGE']);
  });

  it('is Trusted when every Tier 2 requirement holds', () => {
    expect(computeTier(trusted, config)).toBe(2);
    expect(missingForNextTier(2, trusted, config)).toEqual([]);
  });

  it('an open fraud case or too few approved submissions keeps a creator at Tier 1', () => {
    expect(computeTier({ ...trusted, hasOpenFraudCase: true }, config)).toBe(1);
    expect(computeTier({ ...trusted, approvedSubmissions: 2 }, config)).toBe(1);
  });

  it('a missing phone keeps everyone at Tier 0', () => {
    expect(computeTier({ ...trusted, phoneVerified: false }, config)).toBe(0);
  });
});

describe('KYC limits', () => {
  it('gives each tier its configured limits', () => {
    expect(limitsFor(0, null, config)).toMatchObject({
      canWithdraw: false,
      instantAllowed: false,
      monthlyLimitSar: 0,
    });
    expect(limitsFor(1, null, config)).toMatchObject({
      canWithdraw: true,
      instantAllowed: false,
      monthlyLimitSar: 1_000_000,
      instantDailyLimitSar: 0,
    });
    expect(limitsFor(2, null, config)).toMatchObject({
      instantAllowed: true,
      monthlyLimitSar: 5_000_000,
      instantDailyLimitSar: 500_000,
      overridden: false,
    });
  });

  it('applies a staff override but never unlocks withdrawals at Tier 0 or instant below Tier 2', () => {
    const override = { monthlyLimitSar: 9_000_000, instantDailyLimitSar: 2_000_000 };
    expect(limitsFor(2, override, config)).toMatchObject({
      monthlyLimitSar: 9_000_000,
      instantDailyLimitSar: 2_000_000,
      overridden: true,
    });
    expect(limitsFor(1, override, config)).toMatchObject({
      monthlyLimitSar: 9_000_000,
      instantAllowed: false,
      instantDailyLimitSar: 0,
    });
    expect(limitsFor(0, override, config)).toMatchObject({
      canWithdraw: false,
      monthlyLimitSar: 0,
    });
  });
});

describe('KYC money', () => {
  it('converts USD to SAR rounding up and back rounding down', () => {
    expect(toSarMinor(100, 'USD', config)).toBe(375);
    expect(toSarMinor(1, 'USD', config)).toBe(4);
    expect(fromSarMinor(1_000_000, 'USD', config)).toBe(266_666);
  });

  it('charges 1.5% on instant withdrawals with a 5 SAR floor', () => {
    expect(instantFeeMinor(100_000, 'SAR', config)).toBe(1_500);
    expect(instantFeeMinor(10_000, 'SAR', config)).toBe(500);
    // 5 SAR is 1.34 USD (rounded up).
    expect(instantFeeMinor(5_000, 'USD', config)).toBe(134);
    expect(instantFeeMinor(100_001, 'SAR', config)).toBe(1_501);
  });

  it('refuses a currency without a configured rate', () => {
    expect(() => toSarMinor(100, 'EUR', config)).toThrow('No SAR rate');
  });

  it('parses the rate table', () => {
    expect(parseRates('usd:3.75, SAR:1,bad,EUR:x')).toEqual({ USD: 3.75, SAR: 1 });
  });
});
