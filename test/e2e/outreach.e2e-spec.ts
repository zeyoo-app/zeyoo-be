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
process.env.OUTREACH_ALLOW_RATE_ABOVE_STANDARD = 'false';

import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ZodValidationPipe } from 'nestjs-zod';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { CampaignService } from '../../src/modules/campaigns/campaigns.public';
import { EarningsSettlementService } from '../../src/modules/payments/application/earnings-settlement.service';
import { PrismaService } from '../../src/platform/database/prisma.service';
import { AllExceptionsFilter } from '../../src/platform/http/all-exceptions.filter';
import { Mailer } from '../../src/platform/mail';

const sentCodes = new Map<string, string>();
const fakeMailer = {
  sendSignInCode: jest.fn().mockImplementation((to: string, code: string) => {
    sentCodes.set(to, code);
    return Promise.resolve();
  }),
  sendNotification: jest.fn().mockResolvedValue(undefined),
};

/** A fixed-offset zone where it is (or isn't) 22:00–08:00 right now. */
function zoneWhere(quiet: boolean): string {
  const utcHour = new Date().getUTCHours();
  for (let offset = -12; offset <= 14; offset += 1) {
    const hour = (utcHour + offset + 24) % 24;
    const isQuiet = hour >= 22 || hour < 8;
    if (isQuiet === quiet) {
      // Etc/GMT signs are inverted: Etc/GMT-3 is UTC+3.
      return offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
    }
  }
  throw new Error('No zone found');
}

/**
 * Templated outreach and negotiation (spec §9): consent, the note filter, the daily
 * limit, follow-ups, quiet hours, the 3-round negotiation, expiry, agreed terms in
 * earnings, and the staff record.
 */
jest.setTimeout(30_000);

describe('Outreach and negotiation (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let http: () => request.SuperTest<request.Test>;
  const runId = Date.now();
  const brand = { email: `out-brand-${runId}@test.dev`, token: '' };
  const creators = Array.from({ length: 4 }, (_, index) => ({
    email: `out-creator-${index}-${runId}@test.dev`,
    token: '',
    userId: '',
  }));
  let organizationId: string;
  let campaignId: string;
  let invitationId: string;

  const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

  const signIn = async (email: string, userType: 'BRAND_USER' | 'CREATOR'): Promise<string> => {
    await http().post('/v1/auth/email/code').send({ email });
    const verified = await http()
      .post('/v1/auth/email/code/verify')
      .send({ email, code: sentCodes.get(email), userType });
    expect(verified.status).toBe(200);
    return verified.body.accessToken as string;
  };

  const thread = async (token: string, path: string) => {
    const response = await http().get(path).set(auth(token));
    expect(response.status).toBe(200);
    return response.body;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(Mailer)
      .useValue(fakeMailer)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    http = () => request(app.getHttpServer()) as unknown as request.SuperTest<request.Test>;

    brand.token = await signIn(brand.email, 'BRAND_USER');
    for (const creator of creators) {
      creator.token = await signIn(creator.email, 'CREATOR');
      creator.userId = (await thread(creator.token, '/v1/me')).id;
    }
    await http()
      .post('/v1/creator-profile')
      .set(auth(creators[0].token))
      .send({ displayName: 'Sara Creator', username: `sara.${runId}`, country: 'SA' });

    const org = await http()
      .post('/v1/organizations')
      .set(auth(brand.token))
      .send({ name: `Oud House ${runId}` });
    organizationId = org.body.id;
    const campaign = await http()
      .post(`/v1/organizations/${organizationId}/campaigns`)
      .set(auth(brand.token))
      .send({
        title: 'Summer Launch',
        description: 'Promote the summer line.',
        platform: 'TIKTOK',
        visibility: 'PRIVATE',
        startDate: '2027-01-01',
        endDate: '2027-03-01',
        currencyCode: 'USD',
        budgetAmount: 500000,
        rewardType: 'FIXED_PER_ITEM',
        rewardAmount: 5000,
        maxRewardPerCreatorAmount: 15000,
      });
    expect(campaign.status).toBe(201);
    campaignId = campaign.body.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('blocks contact details and outside links in the note, and notes over 300 characters', async () => {
    for (const note of ['Call +966 50 123 4567', 'Write to sara@brand.com', 'See brand.com/x']) {
      const response = await http()
        .post(`/v1/campaigns/${campaignId}/invitations`)
        .set(auth(brand.token))
        .send({ creatorUserId: creators[0].userId, note });
      expect(response.status).toBe(400);
    }
    const tooLong = await http()
      .post(`/v1/campaigns/${campaignId}/invitations`)
      .set(auth(brand.token))
      .send({ creatorUserId: creators[0].userId, note: 'x'.repeat(301) });
    expect(tooLong.status).toBe(400);
    expect(await prisma.campaignInvitation.count({ where: { campaignId } })).toBe(0);
  });

  it('sends the templated invitation with round 1 at the standard reward; quiet hours hold the push only', async () => {
    await http()
      .patch('/v1/me/outreach-settings')
      .set(auth(creators[0].token))
      .send({ timeZone: zoneWhere(true), locale: 'ar' })
      .expect(200);

    const response = await http()
      .post(`/v1/campaigns/${campaignId}/invitations`)
      .set(auth(brand.token))
      .send({ creatorUserId: creators[0].userId, note: 'We love your style.' });
    expect(response.status).toBe(201);
    invitationId = response.body.invitationId;

    const view = await thread(brand.token, `/v1/campaigns/${campaignId}/outreach/${invitationId}`);
    expect(view.currentOffer).toMatchObject({
      round: 1,
      proposedBy: 'BRAND',
      rewardAmount: 5000,
      postCount: 1,
    });
    expect(view.messages[0].bodyEn).toContain('Hi Sara Creator, Oud House');
    expect(view.messages[0].bodyEn).toContain(
      'earn USD 50.00 per post. We love your style. See the brief',
    );
    expect(view.messages[0].bodyAr).toContain('مرحبًا Sara Creator');

    const stored = await prisma.outreachMessage.findFirstOrThrow({ where: { invitationId } });
    expect(stored).toMatchObject({
      kind: 'INVITATION',
      pushSent: false,
      pushHeldReason: 'QUIET_HOURS',
    });
    // In-app (in the creator's language) and email still arrive.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const inApp = await prisma.notification.findFirst({
      where: { userId: creators[0].userId, type: 'OUTREACH_INVITATION' },
    });
    expect(inApp?.title).toBe('دعوة جديدة لحملة');
    expect(fakeMailer.sendNotification).toHaveBeenCalled();
  });

  it('pushes outside quiet hours', async () => {
    await http()
      .patch('/v1/me/outreach-settings')
      .set(auth(creators[3].token))
      .send({ timeZone: zoneWhere(false) })
      .expect(200);
    const response = await http()
      .post(`/v1/campaigns/${campaignId}/invitations`)
      .set(auth(brand.token))
      .send({ creatorUserId: creators[3].userId });
    expect(response.status).toBe(201);
    const stored = await prisma.outreachMessage.findFirstOrThrow({
      where: { invitationId: response.body.invitationId },
    });
    expect(stored).toMatchObject({ pushSent: true, pushHeldReason: null });
  });

  it('respects "Stop all brand offers" and "Mute this brand", both reversible', async () => {
    const target = creators[1];
    await http()
      .patch('/v1/me/outreach-settings')
      .set(auth(target.token))
      .send({ receiveBrandOffers: false })
      .expect(200);
    const stopped = await http()
      .post(`/v1/campaigns/${campaignId}/invitations`)
      .set(auth(brand.token))
      .send({ creatorUserId: target.userId });
    expect(stopped.status).toBe(409);

    await http()
      .patch('/v1/me/outreach-settings')
      .set(auth(target.token))
      .send({ receiveBrandOffers: true });
    await http()
      .post('/v1/me/outreach-mutes')
      .set(auth(target.token))
      .send({ organizationId })
      .expect(204);
    const muted = await http()
      .post(`/v1/campaigns/${campaignId}/invitations`)
      .set(auth(brand.token))
      .send({ creatorUserId: target.userId });
    expect(muted.status).toBe(409);
    const mutes = await thread(target.token, '/v1/me/outreach-mutes');
    expect(mutes).toEqual([
      expect.objectContaining({ organizationId, name: `Oud House ${runId}` }),
    ]);

    await http()
      .delete(`/v1/me/outreach-mutes/${organizationId}`)
      .set(auth(target.token))
      .expect(204);
    const allowed = await http()
      .post(`/v1/campaigns/${campaignId}/invitations`)
      .set(auth(brand.token))
      .send({ creatorUserId: target.userId });
    expect(allowed.status).toBe(201);
  });

  it('allows one email invite to someone not on Zeyoo, and no second one', async () => {
    const email = `newcomer-${runId}@test.dev`;
    const first = await http()
      .post(`/v1/campaigns/${campaignId}/invitations`)
      .set(auth(brand.token))
      .send({ creatorEmail: email });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ invitationId: null, emailedTo: email });
    expect(fakeMailer.sendNotification).toHaveBeenCalledWith(
      email,
      expect.any(String),
      expect.stringContaining('Create your free Zeyoo account'),
      expect.anything(),
    );
    const second = await http()
      .post(`/v1/campaigns/${campaignId}/invitations`)
      .set(auth(brand.token))
      .send({ creatorEmail: email });
    expect(second.status).toBe(409);
  });

  it('allows at most 2 follow-ups, at least 72 hours apart', async () => {
    const path = `/v1/campaigns/${campaignId}/outreach/${invitationId}/follow-up`;
    // Moves the thread 73 hours into the past, keeping the messages' order.
    const backdate = () =>
      prisma.$executeRaw`UPDATE "outreach_messages" SET "createdAt" = "createdAt" - interval '73 hours' WHERE "invitationId" = ${invitationId}::uuid`;

    expect((await http().post(path).set(auth(brand.token))).status).toBe(409);
    await backdate();
    expect((await http().post(path).set(auth(brand.token))).status).toBe(201);
    expect((await http().post(path).set(auth(brand.token))).status).toBe(409);
    await backdate();
    const second = await http().post(path).set(auth(brand.token));
    expect(second.status).toBe(201);
    expect(second.body.followUpsSent).toBe(2);
    expect(second.body.messages.at(-1).bodyEn).toContain('is still open until');
    await backdate();
    const third = await http().post(path).set(auth(brand.token));
    expect(third.status).toBe(409);
    expect(third.body.message).toMatch(/2 follow-ups/);
  });

  it('runs the negotiation: one creator counter, a brand counter, then accept or decline only', async () => {
    const creator = creators[0];
    const mine = await thread(creator.token, `/v1/me/outreach/${invitationId}`);
    expect(mine.allowedActions).toEqual(['ACCEPT', 'DECLINE', 'COUNTER']);
    expect(mine.messages[0].body).toBe(mine.messages[0].bodyAr); // Arabic for this creator
    const respond = (token: string, path: string, body: object) =>
      http().post(path).set(auth(token)).send(body);
    const creatorPath = (offerId: string) =>
      `/v1/me/outreach/${invitationId}/offers/${offerId}/respond`;
    const brandPath = (offerId: string) =>
      `/v1/campaigns/${campaignId}/outreach/${invitationId}/offers/${offerId}/respond`;

    // The flag is off: no rate above the standard reward.
    const above = await respond(creator.token, creatorPath(mine.currentOffer.id), {
      action: 'COUNTER',
      rewardAmount: 6000,
    });
    expect(above.status).toBe(400);

    // The brand can't answer its own offer.
    expect(
      (await respond(brand.token, brandPath(mine.currentOffer.id), { action: 'ACCEPT' })).status,
    ).toBe(409);

    const countered = await respond(creator.token, creatorPath(mine.currentOffer.id), {
      action: 'COUNTER',
      rewardAmount: 4500,
      postCount: 3,
    });
    expect(countered.status).toBe(201);
    expect(countered.body.currentOffer).toMatchObject({
      round: 2,
      proposedBy: 'CREATOR',
      postCount: 3,
    });
    expect(countered.body.allowedActions).toEqual([]);
    const counterMessage = await prisma.outreachMessage.findFirstOrThrow({
      where: { invitationId, kind: 'COUNTER_OFFER' },
    });
    expect(counterMessage.bodyEn).toContain(
      'Sara Creator is interested in "Summer Launch" and proposes 3 posts at USD 45.00 per post',
    );

    const brandCounter = await respond(brand.token, brandPath(countered.body.currentOffer.id), {
      action: 'COUNTER',
      rewardAmount: 4000,
    });
    expect(brandCounter.status).toBe(201);
    expect(brandCounter.body.currentOffer).toMatchObject({
      round: 3,
      proposedBy: 'BRAND',
      rewardAmount: 4000,
      postCount: 3,
    });

    const final = await thread(creator.token, `/v1/me/outreach/${invitationId}`);
    expect(final.allowedActions).toEqual(['ACCEPT', 'DECLINE']);
    const noMoreCounters = await respond(creator.token, creatorPath(final.currentOffer.id), {
      action: 'COUNTER',
      postCount: 2,
    });
    expect(noMoreCounters.status).toBe(409);

    const accepted = await respond(creator.token, creatorPath(final.currentOffer.id), {
      action: 'ACCEPT',
    });
    expect(accepted.status).toBe(201);
    expect(accepted.body.agreedTerms).toMatchObject({ rewardAmount: 4000, postCount: 3 });
    expect(accepted.body.messages.at(-1).bodyEn).toContain(
      'agreed to 3 posts at USD 40.00 per post for "Summer Launch"',
    );
    // A second answer to the same offer is refused.
    expect(
      (await respond(creator.token, creatorPath(final.currentOffer.id), { action: 'DECLINE' }))
        .status,
    ).toBe(409);
  });

  it('tells a creator who agreed terms on a draft when the campaign goes live', async () => {
    const accepted = await thread(creators[0].token, `/v1/me/outreach/${invitationId}`);
    expect(accepted.campaign.status).toBe('DRAFT');
    expect(accepted.messages.at(-1).bodyEn).toContain('publishes the campaign');

    // Unpaid: the code tells the apps to open the payment step.
    const unpaid = await http().post(`/v1/campaigns/${campaignId}/publish`).set(auth(brand.token));
    expect(unpaid.status).toBe(409);
    expect(unpaid.body.code).toBe('CAMPAIGN_NOT_FUNDED');

    // Funding goes through Stripe, so the budget is marked paid directly.
    const settle = jest
      .spyOn(
        app.get(CampaignService) as unknown as { assertFunded: () => Promise<void> },
        'assertFunded',
      )
      .mockResolvedValue(undefined);
    await http().post(`/v1/campaigns/${campaignId}/publish`).set(auth(brand.token)).expect(200);
    settle.mockRestore();

    const live = await prisma.notification.findMany({ where: { type: 'OUTREACH_CAMPAIGN_LIVE' } });
    const told = live.filter((n) => creators.some((c) => c.userId === n.userId));
    expect(told.map((n) => n.userId)).toEqual([creators[0].userId]); // only the one who agreed
    expect(told[0].link).toBe(`/creator/campaigns/${campaignId}`);
    expect(told[0].body).toContain('أصبحت حملة "Summer Launch"'); // in this creator's language
    await http().get(`/v1/campaigns/${campaignId}`).set(auth(creators[0].token)).expect(200);
    await prisma.campaign.update({ where: { id: campaignId }, data: { status: 'DRAFT' } });
  });

  it('pays the agreed terms, within the per-creator cap', async () => {
    const campaign = await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } });
    const quote = await app.get(EarningsSettlementService).quote(campaign, creators[0].userId, 0);
    // 3 posts × 40.00 = 120.00, under the 150.00 cap.
    expect(quote).toMatchObject({ rewardMinor: 4000, entitledMinor: 12000, capMinor: 15000 });
    const standard = await app
      .get(EarningsSettlementService)
      .quote(campaign, creators[3].userId, 0);
    expect(standard).toMatchObject({ rewardMinor: 5000, entitledMinor: 5000 });
  });

  it('lapses an offer after 5 days without an answer', async () => {
    const lapsing = await prisma.campaignInvitation.findFirstOrThrow({
      where: { campaignId, creatorUserId: creators[3].userId },
      include: { offers: true },
    });
    await prisma.campaignOffer.update({
      where: { id: lapsing.offers[0].id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const view = await thread(creators[3].token, `/v1/me/outreach/${lapsing.id}`);
    expect(view).toMatchObject({ status: 'EXPIRED', currentOffer: null, allowedActions: [] });
    expect(view.messages.at(-1).kind).toBe('OFFER_EXPIRED');
    const late = await http()
      .post(`/v1/me/outreach/${lapsing.id}/offers/${lapsing.offers[0].id}/respond`)
      .set(auth(creators[3].token))
      .send({ action: 'ACCEPT' });
    expect(late.status).toBe(409);
  });

  it('stops at 50 new outreach messages per organization per day', async () => {
    const quota = await thread(brand.token, `/v1/organizations/${organizationId}/outreach/quota`);
    const fillers = 50 - quota.used - 1;
    await prisma.outreachMessage.createMany({
      data: Array.from({ length: fillers }, (_, index) => ({
        campaignId,
        organizationId,
        recipientEmail: `filler-${index}-${runId}@test.dev`,
        kind: 'EMAIL_INVITE' as const,
        template: 'EMAIL_INVITE',
        bodyEn: 'x',
        bodyAr: 'x',
      })),
    });
    const fiftieth = await http()
      .post(`/v1/campaigns/${campaignId}/invitations`)
      .set(auth(brand.token))
      .send({ creatorUserId: creators[2].userId });
    expect(fiftieth.status).toBe(201);
    const over = await http()
      .post(`/v1/campaigns/${campaignId}/invitations`)
      .set(auth(brand.token))
      .send({ creatorEmail: `one-too-many-${runId}@test.dev` });
    expect(over.status).toBe(429);
    expect(
      await thread(brand.token, `/v1/organizations/${organizationId}/outreach/quota`),
    ).toMatchObject({
      limit: 50,
      used: 50,
      remaining: 0,
    });
  });

  it('keeps every message and offer for staff', async () => {
    const staffEmail = `out-staff-${runId}@test.dev`;
    await prisma.staffAccount.create({ data: { email: staffEmail, role: 'SUPER_ADMIN' } });
    await http().post('/v1/admin/auth/code').send({ email: staffEmail });
    const session = await http()
      .post('/v1/admin/auth/code/verify')
      .send({ email: staffEmail, code: sentCodes.get(staffEmail) });
    const staff = session.body.accessToken as string;

    const log = await thread(
      staff,
      `/v1/admin/outreach/messages?campaignId=${campaignId}&kind=COUNTER_OFFER`,
    );
    expect(log.total).toBe(1);
    expect(log.items[0]).toMatchObject({ campaignTitle: 'Summer Launch', kind: 'COUNTER_OFFER' });
    const full = await thread(staff, `/v1/admin/outreach/threads/${invitationId}`);
    expect(full.offers.map((offer: { status: string }) => offer.status)).toEqual([
      'COUNTERED',
      'COUNTERED',
      'ACCEPTED',
    ]);
    expect(full.messages.map((message: { kind: string }) => message.kind)).toEqual([
      'INVITATION',
      'FOLLOW_UP',
      'FOLLOW_UP',
      'COUNTER_OFFER',
      'BRAND_COUNTER',
      'OFFER_ACCEPTED',
    ]);
    // Brands and creators can't reach the staff record.
    expect((await http().get('/v1/admin/outreach/messages').set(auth(brand.token))).status).toBe(
      403,
    );
  });
});
