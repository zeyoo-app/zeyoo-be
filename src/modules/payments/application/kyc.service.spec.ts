import { ConflictException, ForbiddenException } from '@nestjs/common';
import { KycService } from './kyc.service';

const DAY_MS = 24 * 60 * 60 * 1000;

const ENV: Record<string, unknown> = {
  KYC_TIER1_MONTHLY_LIMIT_SAR: 10_000,
  KYC_TIER2_MONTHLY_LIMIT_SAR: 50_000,
  KYC_INSTANT_DAILY_LIMIT_SAR: 5_000,
  KYC_INSTANT_FEE_BPS: 150,
  KYC_INSTANT_FEE_MIN_SAR: 5,
  KYC_TIER2_MIN_ACCOUNT_DAYS: 30,
  KYC_TIER2_MIN_APPROVED_SUBMISSIONS: 3,
  KYC_RATES_TO_SAR: 'USD:3.75,SAR:1',
};

interface Setup {
  tier?: 0 | 1 | 2;
  withdrawals?: { amount: number; currencyCode: string; speed: string; createdAt: Date }[];
  override?: {
    monthlyLimitOverrideSar: number | null;
    instantDailyLimitOverrideSar: number | null;
  };
}

function build({ tier = 2, withdrawals = [], override }: Setup = {}) {
  const trusted = tier === 2;
  const verified = tier >= 1;
  const record = {
    creatorUserId: 'creator-1',
    idDocumentType: trusted ? 'NATIONAL_ID' : null,
    idDocumentCheckedAt: trusted ? new Date() : null,
    mawthooqLicenceNumber: null,
    monthlyLimitOverrideSar: override?.monthlyLimitOverrideSar ?? null,
    instantDailyLimitOverrideSar: override?.instantDailyLimitOverrideSar ?? null,
  };
  const prisma = {
    creatorKyc: { findUnique: jest.fn().mockResolvedValue(record), upsert: jest.fn() },
    payoutAccount: {
      findUnique: jest.fn().mockResolvedValue(verified ? { stripeAccountId: 'acct_1' } : null),
    },
    withdrawal: { findMany: jest.fn().mockResolvedValue(withdrawals) },
  };
  const users = {
    findById: jest.fn().mockResolvedValue({
      emailVerifiedAt: new Date(),
      phoneVerifiedAt: new Date(),
      createdAt: new Date(Date.now() - 60 * DAY_MS),
    }),
  };
  const profiles = {
    getOwn: jest.fn().mockResolvedValue({ verificationStatus: verified ? 'VERIFIED' : 'PENDING' }),
  };
  const submissions = {
    listOwn: jest
      .fn()
      .mockResolvedValue([
        { status: 'APPROVED' },
        { status: 'APPROVED' },
        { status: 'APPROVED' },
        { status: 'REJECTED' },
      ]),
  };
  const fraud = { listForCreator: jest.fn().mockResolvedValue([]) };
  const gateway = { isPayoutAccountReady: jest.fn().mockResolvedValue(true) };
  const config = { get: (key: string) => ENV[key] };
  const service = new KycService(
    prisma as never,
    users as never,
    profiles as never,
    submissions as never,
    fraud as never,
    gateway as never,
    config as never,
  );
  return { service, prisma, fraud };
}

describe('KycService', () => {
  it('reports the tier, next steps and remaining limits in the wallet currency', async () => {
    const { service } = build({
      tier: 1,
      withdrawals: [
        { amount: 100_000, currencyCode: 'USD', speed: 'STANDARD', createdAt: new Date() },
      ],
    });

    const status = await service.status('creator-1', 'USD');

    expect(status).toMatchObject({
      tier: 1,
      nextTier: 2,
      missingForNextTier: ['ID_DOCUMENT_CHECKED'],
      canWithdraw: true,
      instantAllowed: false,
      // 10,000 SAR = 2,666.66 USD; 1,000 USD (3,750 SAR) already used.
      monthlyLimit: { amountMinor: 266_666, currencyCode: 'USD' },
      monthlyUsed: { amountMinor: 100_000, currencyCode: 'USD' },
      monthlyRemaining: { amountMinor: 166_666, currencyCode: 'USD' },
    });
  });

  it('refuses any withdrawal at Tier 0', async () => {
    const { service } = build({ tier: 0 });
    await expect(service.quote('creator-1', 1_000, 'SAR', 'STANDARD')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('refuses instant withdrawals below Tier 2', async () => {
    const { service } = build({ tier: 1 });
    await expect(service.quote('creator-1', 10_000, 'SAR', 'INSTANT')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('enforces the monthly limit, converting USD withdrawals to SAR', async () => {
    const { service } = build({
      tier: 1,
      withdrawals: [
        { amount: 200_000, currencyCode: 'USD', speed: 'STANDARD', createdAt: new Date() },
      ],
    });
    // 2,000 USD used = 7,500 SAR; 2,500 SAR (666.66 USD) left.
    await expect(service.quote('creator-1', 66_666, 'USD', 'STANDARD')).resolves.toMatchObject({
      fee: { amountMinor: 0 },
      net: { amountMinor: 66_666 },
    });
    await expect(service.quote('creator-1', 66_667, 'USD', 'STANDARD')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('enforces the daily instant cap separately from the monthly limit', async () => {
    const { service } = build({
      withdrawals: [
        { amount: 400_000, currencyCode: 'SAR', speed: 'INSTANT', createdAt: new Date() },
      ],
    });
    await expect(service.quote('creator-1', 100_001, 'SAR', 'INSTANT')).rejects.toThrow(
      'daily instant limit',
    );
    // The same amount is fine as a standard withdrawal.
    await expect(service.quote('creator-1', 100_001, 'SAR', 'STANDARD')).resolves.toBeDefined();
  });

  it('prices an instant withdrawal at 1.5% with a 5 SAR minimum', async () => {
    const { service } = build();
    await expect(service.quote('creator-1', 200_000, 'SAR', 'INSTANT')).resolves.toMatchObject({
      fee: { amountMinor: 3_000, currencyCode: 'SAR' },
      net: { amountMinor: 197_000 },
    });
    await expect(service.quote('creator-1', 10_000, 'SAR', 'INSTANT')).resolves.toMatchObject({
      fee: { amountMinor: 500 },
    });
    await expect(service.quote('creator-1', 400, 'SAR', 'INSTANT')).rejects.toThrow(
      'larger than the instant withdrawal fee',
    );
  });

  it('uses a staff override in place of the tier limit', async () => {
    const { service } = build({
      tier: 1,
      override: { monthlyLimitOverrideSar: 2_000_000, instantDailyLimitOverrideSar: null },
    });
    await expect(service.quote('creator-1', 1_500_000, 'SAR', 'STANDARD')).resolves.toBeDefined();
    const status = await service.status('creator-1', 'SAR');
    expect(status).toMatchObject({ overridden: true, monthlyLimit: { amountMinor: 2_000_000 } });
  });

  it('drops a creator with an open fraud case to Tier 1', async () => {
    const { service, fraud } = build();
    fraud.listForCreator.mockResolvedValue([{ status: 'OPEN' }]);
    const status = await service.status('creator-1', 'SAR');
    expect(status).toMatchObject({ tier: 1, missingForNextTier: ['NO_OPEN_FRAUD_CASE'] });
  });

  it('stores an override in halalas', async () => {
    const { service, prisma } = build();
    await service.setLimitOverride('creator-1', 'admin-1', {
      monthlyLimitSar: 75_000,
      instantDailyLimitSar: null,
      note: 'Agency account',
    });
    expect(prisma.creatorKyc.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          monthlyLimitOverrideSar: 7_500_000,
          instantDailyLimitOverrideSar: null,
          overrideByUserId: 'admin-1',
        }),
      }),
    );
  });
});
