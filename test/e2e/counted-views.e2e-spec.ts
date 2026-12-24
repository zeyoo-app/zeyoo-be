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

import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ZodValidationPipe } from 'nestjs-zod';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/platform/database/prisma.service';
import { AllExceptionsFilter } from '../../src/platform/http/all-exceptions.filter';
import { Mailer } from '../../src/platform/mail';

const checkoutReferences: string[] = [];
const fakePaymentGateway = {
  createFundingCheckout: jest.fn().mockImplementation(() => {
    const reference = `cs_test_${Date.now()}_${Math.random()}`;
    checkoutReferences.push(reference);
    return Promise.resolve({ reference, url: `https://checkout.test/${reference}` });
  }),
  refundPayment: jest.fn().mockResolvedValue({ refundId: 're_test' }),
  createPayout: jest.fn().mockResolvedValue({ payoutId: 'po_test' }),
  createPayoutOnboarding: jest.fn(),
  isPayoutAccountReady: jest.fn().mockResolvedValue(false),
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

/**
 * Stands in for YouTube: every read returns `nextMetrics`, as an adapter would after
 * reading the platform (views, plus the ad views and reach the platform split out).
 */
let nextMetrics: Record<string, unknown> = {};
const fakeYouTube = {
  platform: 'YOUTUBE',
  requiresCreatorToken: false,
  isConfigured: () => true,
  fetchMetrics: jest
    .fn()
    .mockImplementation(() =>
      Promise.resolve({
        likes: 0,
        comments: 0,
        shares: null,
        ...nextMetrics,
        capturedAt: new Date(),
      }),
    ),
};

describe('Counted views (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let http: () => request.SuperTest<request.Test>;

  const runId = Date.now();
  const brand = { email: `cv-brand-${runId}@test.dev`, token: '' };
  const creator = { email: `cv-creator-${runId}@test.dev`, token: '', userId: '' };
  let organizationId = '';
  let campaignId = '';
  let submissionId = '';

  const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

  const signIn = async (email: string, userType: 'BRAND_USER' | 'CREATOR'): Promise<string> => {
    await http().post('/v1/auth/email/code').send({ email });
    const verified = await http()
      .post('/v1/auth/email/code/verify')
      .send({ email, code: sentCodes.get(email), userType });
    expect(verified.status).toBe(200);
    return verified.body.accessToken as string;
  };

  const settleCheckout = async (reference: string): Promise<void> => {
    fakePaymentGateway.parseWebhookEvent.mockReturnValueOnce({
      kind: 'FUNDING_SUCCEEDED',
      reference,
    });
    const webhook = await http()
      .post('/v1/webhooks/stripe')
      .set('stripe-signature', 't=1,v1=fake')
      .set('Content-Type', 'application/json')
      .send({ type: 'checkout.session.completed' });
    expect(webhook.status).toBe(204);
  };

  /** A funded, published campaign the creator has joined and posted to. */
  const campaignWithPost = async (
    title: string,
  ): Promise<{ campaignId: string; submissionId: string }> => {
    const created = await http()
      .post(`/v1/organizations/${organizationId}/campaigns`)
      .set(auth(brand.token))
      .send({
        title: `${title} ${runId}`,
        description: 'Pays per 1,000 counted views.',
        platforms: ['YOUTUBE'],
        contentType: 'UGC',
        visibility: 'PUBLIC',
        startDate: '2026-01-01',
        endDate: '2027-03-01',
        currencyCode: 'USD',
        budgetAmount: 100_000,
        rewardType: 'PER_VIEW',
        // $5.00 per 1,000 counted views.
        rewardAmount: 500,
      });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    await http()
      .post(`/v1/campaigns/${id}/funding`)
      .set(auth(brand.token))
      .send({ amountMinor: 100_000 });
    await settleCheckout(checkoutReferences.at(-1) as string);
    expect((await http().post(`/v1/campaigns/${id}/publish`).set(auth(brand.token))).status).toBe(
      200,
    );

    const applied = await http()
      .post(`/v1/campaigns/${id}/applications`)
      .set(auth(creator.token))
      .send({ acceptedTerms: true });
    expect(applied.status).toBe(201);
    await http().post(`/v1/applications/${applied.body.id}/approve`).set(auth(brand.token));

    const submitted = await http()
      .post(`/v1/campaigns/${id}/submissions`)
      .set(auth(creator.token))
      .send({
        contentType: 'LINK',
        posts: [{ platform: 'YOUTUBE', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }],
      });
    expect(submitted.status).toBe(201);
    return { campaignId: id, submissionId: submitted.body.id as string };
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider('PaymentGatewayPort')
      .useValue(fakePaymentGateway)
      .overrideProvider(Mailer)
      .useValue(fakeMailer)
      .overrideProvider('PlatformMetricsAdapters')
      .useValue([fakeYouTube])
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    http = () => request(app.getHttpServer()) as unknown as request.SuperTest<request.Test>;

    brand.token = await signIn(brand.email, 'BRAND_USER');
    creator.token = await signIn(creator.email, 'CREATOR');
    creator.userId = (await http().get('/v1/me').set(auth(creator.token))).body.id;
    await http()
      .post('/v1/creator-profile')
      .set(auth(creator.token))
      .send({ displayName: 'Counted Creator', username: `counted.${runId}`, country: 'AE' });
    const org = await http()
      .post('/v1/organizations')
      .set(auth(brand.token))
      .send({ name: `Counted Brand ${runId}` });
    organizationId = org.body.id;
    ({ campaignId, submissionId } = await campaignWithPost('Counted'));
  });

  afterAll(async () => {
    await app.close();
  });

  it('quotes the approval on counted views, not raw views', async () => {
    // 10,000 views: 2,000 from ads, and only 4,000 accounts reached (cap 6,000).
    nextMetrics = { views: 10_000, likes: 400, comments: 40, paidViews: 2_000, reach: 4_000 };

    const preview = await http()
      .get(`/v1/submissions/${submissionId}/payout-preview`)
      .set(auth(brand.token));

    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ totalViews: 10_000, totalCountedViews: 6_000 });
    expect(preview.body.quote).toMatchObject({ views: 6_000, payNowMinor: 3_000 });
  });

  it('accrues PER_VIEW earnings on counted views when the brand approves', async () => {
    const approved = await http()
      .post(`/v1/submissions/${submissionId}/approve`)
      .set(auth(brand.token))
      .send({});

    expect(approved.status).toBe(200);
    // 6,000 counted views × $5 per 1,000 = $30.00, not the $50.00 raw views would pay.
    expect(approved.body).toMatchObject({ paidNowMinor: 3_000, views: 6_000 });
    const earning = await prisma.creatorEarning.findFirst({
      where: { campaignId, creatorUserId: creator.userId },
    });
    expect(earning?.accruedAmount).toBe(3_000);
  });

  it('stores each exclusion with its reason and shows the creator both numbers', async () => {
    const posts = await http()
      .get(`/v1/me/campaigns/${campaignId}/counted-views`)
      .set(auth(creator.token));

    expect(posts.status).toBe(200);
    expect(posts.body).toHaveLength(1);
    expect(posts.body[0]).toMatchObject({
      platform: 'YOUTUBE',
      views: 10_000,
      countedViews: 6_000,
    });
    expect(posts.body[0].exclusions).toEqual(
      expect.arrayContaining([
        { reason: 'PAID_VIEWS', views: 2_000 },
        { reason: 'REPEAT_VIEWERS', views: 2_000 },
      ]),
    );
    expect(posts.body[0].nextReadAt).not.toBeNull();
    expect(posts.body[0].frozenAt).toBeNull();

    const mine = await http().get('/v1/me/campaign-earnings').set(auth(creator.token));
    expect(
      mine.body.find((row: { campaignId: string }) => row.campaignId === campaignId),
    ).toMatchObject({ views: 10_000, countedViews: 6_000, accruedMinor: 3_000, final: false });
  });

  it('pays only the increase in counted views later', async () => {
    nextMetrics = { views: 16_000, likes: 640, comments: 60, paidViews: 2_000, reach: 10_000 };

    const paid = await http().post(`/v1/submissions/${submissionId}/pay`).set(auth(brand.token));

    // 14,000 counted (cap 15,000) → $70.00 in all, $40.00 of it new.
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({ paidNowMinor: 4_000, views: 14_000 });
  });

  it('shows the brand the counted total and the risk score', async () => {
    const earnings = await http()
      .get(`/v1/campaigns/${campaignId}/earnings`)
      .set(auth(brand.token));

    expect(earnings.status).toBe(200);
    expect(earnings.body.creators[0]).toMatchObject({
      creatorUserId: creator.userId,
      views: 16_000,
      countedViews: 14_000,
      accruedMinor: 7_000,
      risk: 'LOW',
      riskScore: 0,
    });

    const views = await http().get(`/v1/submissions/${submissionId}/views`).set(auth(brand.token));
    expect(views.body.posts[0]).toMatchObject({ views: 16_000, countedViews: 14_000 });
  });

  it('pauses earnings and opens a fraud case when the risk score reaches 70', async () => {
    // Hollow engagement (0.1%) and views lasting 1 second: 40 + 40 = 80.
    nextMetrics = { views: 40_000, likes: 40, comments: 0, avgWatchSeconds: 1 };

    const paid = await http().post(`/v1/submissions/${submissionId}/pay`).set(auth(brand.token));

    expect(paid.status).toBe(200);
    expect(paid.body.paidNowMinor).toBe(0);
    const state = await prisma.creatorRiskState.findUnique({
      where: { campaignId_creatorUserId: { campaignId, creatorUserId: creator.userId } },
    });
    expect(state).toMatchObject({ level: 'HIGH', score: 80 });
    expect(state?.signals).toEqual(['HOLLOW_ENGAGEMENT', 'NO_WATCHING']);
    const fraudCase = await prisma.fraudCase.findFirst({
      where: { campaignId, creatorUserId: creator.userId, status: 'OPEN' },
    });
    expect(fraudCase).toMatchObject({ level: 'HIGH', createdByUserId: null });
  });

  it('freezes counted views when the campaign closes, making earnings final', async () => {
    const closed = await http().post(`/v1/campaigns/${campaignId}/close`).set(auth(brand.token));
    expect(closed.status).toBe(200);

    const posts = await http()
      .get(`/v1/me/campaigns/${campaignId}/counted-views`)
      .set(auth(creator.token));
    expect(posts.body[0].frozenAt).not.toBeNull();
    expect(posts.body[0].nextReadAt).toBeNull();

    const mine = await http().get('/v1/me/campaign-earnings').set(auth(creator.token));
    expect(
      mine.body.find((row: { campaignId: string }) => row.campaignId === campaignId),
    ).toMatchObject({ final: true });

    const typed = await http()
      .post(`/v1/submissions/${submissionId}/views`)
      .set(auth(brand.token))
      .send({ views: 99_999 });
    expect(typed.status).toBe(409);
  });

  it('refuses typed-in views on a Clipping campaign', async () => {
    const clipping = await campaignWithPost('Clipping');
    // A Clipping campaign from before clips had their own terms.
    await prisma.campaign.update({
      where: { id: clipping.campaignId },
      data: { contentType: 'CLIPPING' },
    });

    const typed = await http()
      .post(`/v1/submissions/${clipping.submissionId}/views`)
      .set(auth(brand.token))
      .send({ views: 50_000 });
    expect(typed.status).toBe(409);
    expect(typed.body.message).toContain(
      'Clipping campaigns only count views read from the platform',
    );

    const ingested = await http()
      .post(`/v1/campaigns/${clipping.campaignId}/metrics`)
      .set(auth(brand.token))
      .send({
        creatorUserId: creator.userId,
        platform: 'YOUTUBE',
        views: 50_000,
        likes: 0,
        comments: 0,
        shares: 0,
      });
    expect(ingested.status).toBe(409);
  });
});
