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
import { PerkParticipation } from '@prisma/client';
import { Test } from '@nestjs/testing';
import { ZodValidationPipe } from 'nestjs-zod';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { ParticipationService } from '../../src/modules/perks/perks.public';
import { PrismaService } from '../../src/platform/database/prisma.service';
import { AllExceptionsFilter } from '../../src/platform/http/all-exceptions.filter';
import { Mailer } from '../../src/platform/mail';

const fakeBillingGateway = {
  createSubscriptionCheckout: jest.fn().mockResolvedValue({ url: 'https://checkout.test/perks' }),
  subscribeWithSavedCard: jest.fn(),
  pendingConfirmation: jest.fn().mockResolvedValue(null),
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

const HOUR_MS = 60 * 60 * 1000;

/**
 * The Perks flow end to end, against a real database: a company subscribes and
 * publishes, creators hold spots (7 days), the company reviews (3 days to resubmit),
 * lapsed holds may rejoin once, approval waits for the minimum views, and the voucher
 * is redeemed once at the counter.
 */
describe('Perks (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let participations: ParticipationService;
  let http: () => request.SuperTest<request.Test>;

  const runId = Date.now();
  const brand = { email: `perk-brand-${runId}@test.dev`, token: '' };
  const creators = ['a', 'b', 'c', 'd'].map((name) => ({
    name,
    email: `perk-${name}-${runId}@test.dev`,
    token: '',
    userId: '',
  }));
  const [ana, ben, cai, dia] = creators;
  // Who wins the race for the two spots decides who plays which part below.
  let holderA = ana;
  let holderB = ben;
  let outsider = cai;

  let organizationId: string;
  let campaignId: string;

  const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

  const signIn = async (email: string, userType: 'BRAND_USER' | 'CREATOR'): Promise<string> => {
    await http().post('/v1/auth/email/code').send({ email }).expect(200);
    const verified = await http()
      .post('/v1/auth/email/code/verify')
      .send({ email, code: sentCodes.get(email), userType })
      .expect(200);
    return verified.body.accessToken as string;
  };

  const billingWebhook = async (event: object): Promise<void> => {
    fakeBillingGateway.parseWebhookEvent.mockReturnValueOnce(event);
    await http()
      .post('/v1/webhooks/stripe/billing')
      .set('stripe-signature', 't=1,v1=fake')
      .set('Content-Type', 'application/json')
      .send({})
      .expect(204);
  };

  const participation = (userId: string): Promise<PerkParticipation> =>
    prisma.perkParticipation.findUniqueOrThrow({
      where: { campaignId_creatorUserId: { campaignId, creatorUserId: userId } },
    });

  /** Moves a deadline into the past, as if the days had gone by. */
  const lapse = async (userId: string): Promise<void> => {
    await prisma.perkParticipation.update({
      where: { campaignId_creatorUserId: { campaignId, creatorUserId: userId } },
      data: { deadlineAt: new Date(Date.now() - 1000) },
    });
  };

  const submit = (token: string, n: number): request.Test =>
    http()
      .post(`/v1/campaigns/${campaignId}/submissions`)
      .set(auth(token))
      .send({
        contentType: 'LINK',
        posts: [{ platform: 'TIKTOK', url: `https://tiktok.com/@c/video/${runId}${n}` }],
      });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider('BillingGatewayPort')
      .useValue(fakeBillingGateway)
      .overrideProvider(Mailer)
      .useValue(fakeMailer)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    participations = app.get(ParticipationService);
    http = () => request(app.getHttpServer()) as unknown as request.SuperTest<request.Test>;

    await prisma.plan.upsert({
      where: { key: 'perks' },
      update: { stripePriceId: 'price_perks_test' },
      create: {
        key: 'perks',
        name: 'Zeyoo Perks',
        priceMinor: 4900,
        currencyCode: 'USD',
        stripePriceId: 'price_perks_test',
      },
    });

    brand.token = await signIn(brand.email, 'BRAND_USER');
    for (const creator of creators) {
      creator.token = await signIn(creator.email, 'CREATOR');
      creator.userId = (await http().get('/v1/me').set(auth(creator.token))).body.id;
      const profile = await http()
        .post('/v1/creator-profile')
        .set(auth(creator.token))
        .send({
          displayName: `Creator ${creator.name}`,
          username: `perk.${creator.name}.${runId}`,
          country: 'SA',
        });
      expect([profile.status, profile.body]).toEqual([201, expect.anything()]);
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('sets up the company store and a Perk campaign draft', async () => {
    organizationId = (
      await http()
        .post('/v1/organizations')
        .set(auth(brand.token))
        .send({ name: `Brew Lab ${runId}` })
        .expect(201)
    ).body.id;

    const store = await http()
      .put(`/v1/organizations/${organizationId}/store`)
      .set(auth(brand.token))
      .send({ address: 'Tahlia St', city: 'Jeddah', countryCode: 'sa', lat: 21.5433, lng: 39.1728 })
      .expect(200);
    expect(store.body).toMatchObject({ storeCountryCode: 'SA', storeTimezone: 'Asia/Riyadh' });

    // Cash terms are refused on a Perk campaign; Perk campaigns are UGC only.
    await http()
      .post(`/v1/organizations/${organizationId}/campaigns`)
      .set(auth(brand.token))
      .send({
        kind: 'PERK',
        title: 'Café Visit Week',
        description: 'Visit and post.',
        platforms: ['TIKTOK'],
        endDate: '2027-06-30',
        budgetAmount: 1000,
        perk: { title: 'Free iced latte', quantity: 2, redeemBy: '2027-07-31' },
      })
      .expect(400);

    const created = await http()
      .post(`/v1/organizations/${organizationId}/campaigns`)
      .set(auth(brand.token))
      .send({
        kind: 'PERK',
        title: 'Café Visit Week',
        description: 'Visit Brew Lab Café, grab a drink and post a short video.',
        platforms: ['TIKTOK'],
        endDate: '2027-06-30',
        perk: { title: 'Free iced latte', quantity: 2, redeemBy: '2027-07-31', minViews: 1000 },
      })
      .expect(201);
    campaignId = created.body.id;
    expect(created.body).toMatchObject({
      kind: 'PERK',
      contentType: 'UGC',
      budgetAmount: null,
      perk: { quantity: 2, reservedCount: 0, minViews: 1000 },
    });
  });

  it('asks for the Perks plan, then publishes once Stripe confirms the subscription', async () => {
    const refused = await http()
      .post(`/v1/campaigns/${campaignId}/publish`)
      .set(auth(brand.token))
      .expect(402);
    expect(refused.body.code ?? refused.body.message).toBeDefined();

    // No saved card: hosted Checkout, and the campaign waits for the subscription.
    const started = await http()
      .post(`/v1/campaigns/${campaignId}/subscribe-and-publish`)
      .set(auth(brand.token))
      .send({ client: 'app' })
      .expect(200);
    expect(started.body).toMatchObject({
      status: 'CHECKOUT',
      checkoutUrl: 'https://checkout.test/perks',
    });
    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } })).status).toBe(
      'DRAFT',
    );

    await billingWebhook({
      kind: 'SUBSCRIPTION_ACTIVATED',
      organizationId,
      stripeSubscriptionId: `sub_${runId}`,
    });

    const live = await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } });
    expect(live).toMatchObject({ status: 'PUBLISHED', publishRequestedAt: null });

    const billing = await http()
      .get(`/v1/organizations/${organizationId}/billing`)
      .set(auth(brand.token))
      .expect(200);
    expect(billing.body).toMatchObject({ perksPlan: 'ACTIVE', cashFeeBps: 500 });
  });

  it('lists the campaign nearest first in Discover, with spots left', async () => {
    const feed = await http()
      .get('/v1/campaigns/discover?kind=PERK&sort=NEAREST')
      .set(auth(ana.token))
      .set('X-Client-Location', '21.55,39.17')
      .expect(200);
    const mine = feed.body.find((campaign: { id: string }) => campaign.id === campaignId);
    expect(mine).toMatchObject({ spotsLeft: 2, store: { city: 'Jeddah' } });
    expect(mine.distanceKm).toBeLessThan(2);
    expect(feed.body.every((campaign: { kind: string }) => campaign.kind === 'PERK')).toBe(true);
  });

  it('hands out exactly as many spots as there are perks, and tells the store', async () => {
    const results = await Promise.all(
      [ana, ben, cai].map((creator) =>
        http().post(`/v1/campaigns/${campaignId}/participation`).set(auth(creator.token)),
      ),
    );
    const statuses = results.map((result) => result.status).sort();
    expect(statuses).toEqual([201, 201, 409]);
    const racers = [ana, ben, cai];
    [holderA, holderB] = racers.filter((_, i) => results[i].status === 201);
    outsider = racers[results.findIndex((result) => result.status === 409)];
    const perk = await prisma.campaignPerk.findUniqueOrThrow({ where: { campaignId } });
    expect(perk.reservedCount).toBe(2);

    const held = results.find((result) => result.status === 201)!.body;
    expect(held).toMatchObject({ status: 'HOLDING', daysLeft: 7, attempt: 1 });

    const notifications = await http()
      .get('/v1/me/notifications')
      .set(auth(brand.token))
      .expect(200);
    const items = (notifications.body.items ?? notifications.body) as {
      type: string;
      title: string;
    }[];
    expect(items.filter((item) => item.type === 'PERK_PARTICIPANT_JOINED')).toHaveLength(2);
  });

  it('only lets a creator holding a spot submit', async () => {
    await submit(outsider.token, 9).expect(409);
  });

  it('gives 3 days to resubmit after a change request, then releases the spot', async () => {
    const submitted = await submit(holderA.token, 1).expect(201);
    expect((await participation(holderA.userId)).status).toBe('SUBMITTED');

    await http()
      .post(`/v1/submissions/${submitted.body.id}/review`)
      .set(auth(brand.token))
      .send({ decision: 'CHANGES_REQUESTED', note: 'Tag @brewlab' })
      .expect(200);
    const asked = await participation(holderA.userId);
    expect(asked.status).toBe('NEEDS_CHANGES');
    const hoursLeft = (asked.deadlineAt!.getTime() - Date.now()) / HOUR_MS;
    expect(hoursLeft).toBeGreaterThan(71.9);
    expect(hoursLeft).toBeLessThanOrEqual(72);

    await lapse(holderA.userId);
    await participations.releaseOverdue();
    expect(await participation(holderA.userId)).toMatchObject({
      status: 'RELEASED',
      releaseReason: 'RESUBMIT_EXPIRED',
    });

    await http()
      .post(`/v1/submissions/${submitted.body.id}/revisions`)
      .set(auth(holderA.token))
      .send({
        contentType: 'LINK',
        posts: [{ platform: 'TIKTOK', url: `https://tiktok.com/@c/video/${runId}2` }],
      })
      .expect(409);
    // A missed resubmission is not a lapsed hold: no rejoin.
    await http()
      .post(`/v1/campaigns/${campaignId}/participation`)
      .set(auth(holderA.token))
      .expect(409);
  });

  it('lets a creator whose hold lapsed rejoin once, and only once', async () => {
    await lapse(holderB.userId);
    await participations.releaseOverdue();
    expect(await participation(holderB.userId)).toMatchObject({
      status: 'RELEASED',
      releaseReason: 'HOLD_EXPIRED',
    });

    const rejoined = await http()
      .post(`/v1/campaigns/${campaignId}/participation`)
      .set(auth(holderB.token))
      .expect(201);
    expect(rejoined.body).toMatchObject({ status: 'HOLDING', attempt: 2, daysLeft: 7 });

    await lapse(holderB.userId);
    await participations.releaseOverdue();
    const mine = await http()
      .get(`/v1/campaigns/${campaignId}/participation`)
      .set(auth(holderB.token))
      .expect(200);
    expect(mine.body).toMatchObject({ status: 'RELEASED', canRejoin: false });
    await http()
      .post(`/v1/campaigns/${campaignId}/participation`)
      .set(auth(holderB.token))
      .expect(409);

    // Every spot went back.
    expect(
      (await prisma.campaignPerk.findUniqueOrThrow({ where: { campaignId } })).reservedCount,
    ).toBe(0);
  });

  let voucherId: string;
  let voucherCode: string;

  it('issues the voucher once an approved post reaches the minimum views', async () => {
    await http().post(`/v1/campaigns/${campaignId}/participation`).set(auth(dia.token)).expect(201);
    const submitted = await submit(dia.token, 3).expect(201);

    const approved = await http()
      .post(`/v1/submissions/${submitted.body.id}/approve`)
      .set(auth(brand.token))
      .send({})
      .expect(200);
    expect(approved.body).toMatchObject({ reward: 'PERK', paidNowMinor: 0 });
    expect((await participation(dia.userId)).status).toBe('AWAITING_VIEWS');

    await http()
      .post(`/v1/campaigns/${campaignId}/metrics`)
      .set(auth(brand.token))
      .send({
        creatorUserId: dia.userId,
        platform: 'TIKTOK',
        views: 1500,
        likes: 90,
        comments: 4,
        shares: 2,
      })
      .expect(201);
    await participations.settleAwaitingViews();

    expect((await participation(dia.userId)).status).toBe('REWARDED');
    const vouchers = await http()
      .get('/v1/me/vouchers?status=ACTIVE')
      .set(auth(dia.token))
      .expect(200);
    expect(vouchers.body).toHaveLength(1);
    expect(vouchers.body[0]).toMatchObject({
      perkTitle: 'Free iced latte',
      store: { city: 'Jeddah' },
      // End of 31 July in Riyadh (UTC+3).
      expiresAt: '2027-07-31T21:00:00.000Z',
    });
    voucherId = vouchers.body[0].id;
    voucherCode = vouchers.body[0].code;
    expect(voucherCode).toMatch(/^ZEY-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  });

  it('redeems the voucher once at the counter', async () => {
    await http().post(`/v1/vouchers/${voucherId}/redeem`).set(auth(holderA.token)).expect(403);

    const redeemed = await http()
      .post(`/v1/vouchers/${voucherId}/redeem`)
      .set(auth(dia.token))
      .expect(200);
    expect(redeemed.body.status).toBe('REDEEMED');
    // A double tap shows the same proof.
    await http().post(`/v1/vouchers/${voucherId}/redeem`).set(auth(dia.token)).expect(200);

    // Staff can check the code however it is typed.
    const lookup = await http()
      .get(
        `/v1/organizations/${organizationId}/vouchers/lookup?code=${voucherCode.toLowerCase().replace(/-/g, ' ')}`,
      )
      .set(auth(brand.token))
      .expect(200);
    expect(lookup.body).toMatchObject({
      status: 'REDEEMED',
      creator: { username: `perk.d.${runId}` },
    });

    // Later, the proof can't be shown again.
    await prisma.perkVoucher.update({
      where: { id: voucherId },
      data: { redeemedAt: new Date(Date.now() - HOUR_MS) },
    });
    await http().post(`/v1/vouchers/${voucherId}/redeem`).set(auth(dia.token)).expect(409);
  });

  it('shows the company its participants and Perks dashboard', async () => {
    const participants = await http()
      .get(`/v1/campaigns/${campaignId}/participants`)
      .set(auth(brand.token))
      .expect(200);
    expect(participants.body).toMatchObject({ quantity: 2, claimed: 1, rewarded: 1, redeemed: 1 });

    const summary = await http()
      .get(`/v1/organizations/${organizationId}/perks/summary`)
      .set(auth(brand.token))
      .expect(200);
    expect(summary.body).toMatchObject({
      activeCampaigns: 1,
      perksClaimed: 1,
      perksAvailable: 2,
      redeemedInStore: 1,
      totalVerifiedViews: 1500,
    });
  });

  it('pauses Perk campaigns when the plan ends, keeping vouchers', async () => {
    await billingWebhook({ kind: 'SUBSCRIPTION_CANCELED', stripeSubscriptionId: `sub_${runId}` });

    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } })).status).toBe(
      'PAUSED',
    );
    const feed = await http().get('/v1/campaigns/discover').set(auth(outsider.token)).expect(200);
    expect(feed.body.some((campaign: { id: string }) => campaign.id === campaignId)).toBe(false);
    // Hidden from creators who never took part, so it can't be joined either.
    await http()
      .post(`/v1/campaigns/${campaignId}/participation`)
      .set(auth(outsider.token))
      .expect(403);
    // The rewarded creator still has their voucher.
    const kept = await http().get('/v1/me/vouchers').set(auth(dia.token)).expect(200);
    expect(kept.body).toHaveLength(1);

    await billingWebhook({
      kind: 'SUBSCRIPTION_STATE_CHANGED',
      stripeSubscriptionId: `sub_${runId}`,
      state: 'ACTIVE',
    });
    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } })).status).toBe(
      'PUBLISHED',
    );
  });

  it('quotes a Cash campaign with the flat 5% Zeyoo fee', async () => {
    const cash = await http()
      .post(`/v1/organizations/${organizationId}/campaigns`)
      .set(auth(brand.token))
      .send({
        title: 'App Launch Buzz',
        description: 'Post about the app.',
        platforms: ['TIKTOK'],
        endDate: '2027-06-30',
        currencyCode: 'USD',
        budgetAmount: 50_000,
        rewardType: 'PER_VIEW',
        rewardAmount: 400,
      })
      .expect(201);
    const quote = await http()
      .get(`/v1/campaigns/${cash.body.id}/funding/quote`)
      .set(auth(brand.token))
      .expect(200);
    expect(quote.body).toEqual({
      budgetMinor: 50_000,
      prizePoolMinor: 0,
      feeMinor: 2_500,
      feeBps: 500,
      totalMinor: 52_500,
      currencyCode: 'USD',
    });

    await http()
      .get(`/v1/campaigns/${campaignId}/funding/quote`)
      .set(auth(brand.token))
      .expect(409);
  });
});
