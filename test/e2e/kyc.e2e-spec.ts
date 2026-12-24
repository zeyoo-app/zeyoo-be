process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? 'postgresql://zeyoo@127.0.0.1:5544/zeyoo?schema=public';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.JWT_ACCESS_SECRET = 'e2e-access-secret-value';
process.env.JWT_REFRESH_SECRET = 'e2e-refresh-secret-value';
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_dummy';
process.env.PAYMENTS_BYPASS_STRIPE = 'false';
process.env.APP_WEB_URL = 'http://localhost:3000';
process.env.R2_ACCOUNT_ID = 'e2e-account';
process.env.R2_ACCESS_KEY_ID = 'e2e-key';
process.env.R2_SECRET_ACCESS_KEY = 'e2e-secret';
process.env.R2_BUCKET = 'e2e-bucket';
process.env.PUBLIC_ASSET_BASE_URL = 'https://cdn.e2e.test';
process.env.LOCAL_SAR_PAYOUTS_ENABLED = 'false';

import { randomUUID } from 'node:crypto';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ZodValidationPipe } from 'nestjs-zod';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { LedgerService } from '../../src/modules/payments/payments.public';
import { SubmissionService } from '../../src/modules/submissions/submissions.public';
import { Money } from '../../src/modules/payments/domain/money';
import { PrismaService } from '../../src/platform/database/prisma.service';
import { AllExceptionsFilter } from '../../src/platform/http/all-exceptions.filter';
import { Mailer } from '../../src/platform/mail';

const fakePaymentGateway = {
  createFundingCheckout: jest.fn(),
  refundPayment: jest.fn(),
  createPayout: jest.fn().mockResolvedValue({ payoutId: 'tr_instant_1' }),
  createPayoutOnboarding: jest.fn(),
  isPayoutAccountReady: jest.fn().mockResolvedValue(true),
  parseWebhookEvent: jest.fn().mockReturnValue({ kind: 'IGNORED' }),
};
const sentCodes = new Map<string, string>();
const fakeMailer = {
  sendSignInCode: jest.fn().mockImplementation((to: string, code: string) => {
    sentCodes.set(to, code);
    return Promise.resolve();
  }),
  sendNotification: jest.fn().mockResolvedValue(undefined),
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Withdrawal tiers end to end against a real database: a Basic creator cannot withdraw,
 * a Verified one is held to the monthly limit, staff record the ID check and raise the
 * limit (audited), and a Trusted creator's instant withdrawal is paid at once with the
 * fee posted to the ledger, unless a risk hold applies.
 */
describe('KYC tiers and instant withdrawals (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let ledger: LedgerService;
  let http: () => request.SuperTest<request.Test>;

  const runId = Date.now();
  const creator = { email: `kyc-creator-${runId}@test.dev`, token: '', userId: '' };
  const staff = { email: `kyc-staff-${runId}@test.dev`, token: '', userId: '' };
  const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider('PaymentGatewayPort')
      .useValue(fakePaymentGateway)
      .overrideProvider(Mailer)
      .useValue(fakeMailer)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    ledger = app.get(LedgerService);
    http = () => request(app.getHttpServer()) as unknown as request.SuperTest<request.Test>;

    await http().post('/v1/auth/email/code').send({ email: creator.email }).expect(200);
    creator.token = (
      await http()
        .post('/v1/auth/email/code/verify')
        .send({ email: creator.email, code: sentCodes.get(creator.email), userType: 'CREATOR' })
        .expect(200)
    ).body.accessToken;
    creator.userId = (await http().get('/v1/me').set(auth(creator.token))).body.id;
    await http()
      .post('/v1/creator-profile')
      .set(auth(creator.token))
      .send({ displayName: 'KYC Creator', username: `kyc.${runId}`, country: 'SA' })
      .expect(201);

    await prisma.staffAccount.create({ data: { email: staff.email, role: 'SUPER_ADMIN' } });
    await http().post('/v1/admin/auth/code').send({ email: staff.email }).expect(200);
    staff.token = (
      await http()
        .post('/v1/admin/auth/code/verify')
        .send({ email: staff.email, code: sentCodes.get(staff.email) })
        .expect(200)
    ).body.accessToken;

    // 30,000 SAR of cleared earnings to withdraw from.
    await ledger.recordEarning(
      randomUUID(),
      creator.userId,
      Money.of(3_000_000, 'SAR'),
      `e2e-${runId}`,
    );
  });

  afterAll(async () => {
    await app.close();
  });

  const kyc = async () =>
    (await http().get('/v1/me/kyc').set(auth(creator.token)).expect(200)).body;

  const withdraw = (amountMinor: number, speed: 'STANDARD' | 'INSTANT' = 'STANDARD') =>
    http()
      .post('/v1/me/withdrawals')
      .set(auth(creator.token))
      .send({ amountMinor, currencyCode: 'SAR', speed });

  it('a Basic creator can earn but not withdraw', async () => {
    const status = await kyc();
    expect(status).toMatchObject({ tier: 0, canWithdraw: false, nextTier: 1 });
    expect(status.missingForNextTier).toEqual(
      expect.arrayContaining(['PHONE_VERIFIED', 'PAYOUT_ACCOUNT_READY', 'IDENTITY_APPROVED']),
    );
    await withdraw(10_000).expect(403);
  });

  it('a Verified creator withdraws within the monthly limit, standard only', async () => {
    await prisma.user.update({
      where: { id: creator.userId },
      data: { phoneVerifiedAt: new Date() },
    });
    await prisma.payoutAccount.create({
      data: { creatorUserId: creator.userId, stripeAccountId: `acct_kyc_${runId}` },
    });
    await prisma.creatorProfile.update({
      where: { userId: creator.userId },
      data: { verificationStatus: 'VERIFIED' },
    });

    expect(await kyc()).toMatchObject({
      tier: 1,
      instantAllowed: false,
      monthlyLimit: { amountMinor: 1_000_000, currencyCode: 'SAR' },
    });
    await withdraw(10_000, 'INSTANT').expect(403);
    await withdraw(1_000_001).expect(409);

    const first = await withdraw(800_000).expect(201);
    expect(first.body).toMatchObject({ status: 'REQUESTED', speed: 'STANDARD', feeAmount: 0 });
    expect(await kyc()).toMatchObject({ monthlyRemaining: { amountMinor: 200_000 } });
    await withdraw(200_001).expect(409);
  });

  it('staff record the ID check and raise the limit; both are in the audit log', async () => {
    await http()
      .put(`/v1/admin/creators/${creator.userId}/kyc/document-check`)
      .set(auth(creator.token))
      .send({ documentType: 'NATIONAL_ID' })
      .expect(403);

    await http()
      .put(`/v1/admin/creators/${creator.userId}/kyc/document-check`)
      .set(auth(staff.token))
      .send({ documentType: 'NATIONAL_ID', mawthooqLicenceNumber: 'MW-12345' })
      .expect(204);
    await http()
      .put(`/v1/admin/creators/${creator.userId}/kyc/limits`)
      .set(auth(staff.token))
      .send({ monthlyLimitSar: 20_000, instantDailyLimitSar: null, note: 'Agency volume' })
      .expect(204);

    const admin = await http()
      .get(`/v1/admin/creators/${creator.userId}/kyc`)
      .set(auth(staff.token))
      .expect(200);
    expect(admin.body).toMatchObject({
      tier: 1,
      overridden: true,
      monthlyLimit: { amountMinor: 2_000_000 },
      idDocument: { type: 'NATIONAL_ID' },
      mawthooqLicenceNumber: 'MW-12345',
      override: { monthlyLimitSar: 20_000, note: 'Agency volume' },
    });

    // The audit interceptor writes after the response; give it a moment.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const audit = await prisma.adminAuditLog.findMany({
      where: { route: { contains: '/kyc/' }, params: { path: ['userId'], equals: creator.userId } },
    });
    expect(audit.map((row) => row.method).sort()).toEqual(['PUT', 'PUT']);
  });

  it('a Trusted creator sees the instant fee and is paid at once, fee in the ledger', async () => {
    // 30 days on Zeyoo and 3 approved submissions.
    await prisma.user.update({
      where: { id: creator.userId },
      data: { createdAt: new Date(Date.now() - 40 * DAY_MS) },
    });
    jest
      .spyOn(app.get(SubmissionService), 'listOwn')
      .mockResolvedValue([
        { status: 'APPROVED' },
        { status: 'APPROVED' },
        { status: 'APPROVED' },
      ] as never);

    const status = await kyc();
    expect(status).toMatchObject({
      tier: 2,
      instantAllowed: true,
      instantDailyLimit: { amountMinor: 500_000 },
      instantFee: { bps: 150, minimum: { amountMinor: 500 } },
    });

    const quote = await http()
      .get('/v1/me/withdrawals/quote')
      .query({ amountMinor: 200_000, currencyCode: 'SAR', speed: 'INSTANT' })
      .set(auth(creator.token))
      .expect(200);
    expect(quote.body).toMatchObject({
      fee: { amountMinor: 3_000 },
      net: { amountMinor: 197_000 },
    });

    await withdraw(500_001, 'INSTANT').expect(409);
    const paid = await withdraw(200_000, 'INSTANT').expect(201);
    expect(paid.body).toMatchObject({
      status: 'PAID',
      speed: 'INSTANT',
      feeAmount: 3_000,
      payoutProvider: 'stripe',
    });
    expect(fakePaymentGateway.createPayout).toHaveBeenCalledWith(
      expect.objectContaining({ amountMinor: 197_000, currencyCode: 'SAR' }),
    );

    const entries = await prisma.ledgerEntry.findMany({
      where: { transaction: { reference: paid.body.id } },
      include: { account: true },
    });
    const sum = (direction: 'DEBIT' | 'CREDIT') =>
      entries.filter((e) => e.direction === direction).reduce((s, e) => s + e.amount, 0);
    expect(sum('DEBIT')).toBe(sum('CREDIT'));
    expect(entries.find((e) => e.account.systemKey === 'PLATFORM_FEE_REVENUE')?.amount).toBe(3_000);
    expect(await kyc()).toMatchObject({ instantRemainingToday: { amountMinor: 300_000 } });
  });

  it('a risk hold still applies to an instant withdrawal', async () => {
    await prisma.creatorRiskState.create({
      data: { campaignId: randomUUID(), creatorUserId: creator.userId, level: 'HIGH' },
    });
    fakePaymentGateway.createPayout.mockClear();

    const held = await withdraw(50_000, 'INSTANT').expect(201);

    expect(held.body).toMatchObject({ status: 'HELD', speed: 'INSTANT' });
    expect(fakePaymentGateway.createPayout).not.toHaveBeenCalled();
  });

  it('earnings still clearing cannot be withdrawn instantly', async () => {
    await prisma.creatorRiskState.deleteMany({ where: { creatorUserId: creator.userId } });
    const balance = await ledger.creatorBalanceMinor(creator.userId, 'SAR');
    await prisma.earningHold.create({
      data: {
        creatorUserId: creator.userId,
        campaignId: randomUUID(),
        amount: balance,
        currencyCode: 'SAR',
        riskLevel: 'LOW',
        availableAt: new Date(Date.now() + 7 * DAY_MS),
      },
    });
    await withdraw(10_000, 'INSTANT').expect(409);
  });
});
