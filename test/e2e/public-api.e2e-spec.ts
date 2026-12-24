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
import { createServer, IncomingHttpHeaders, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { ZodValidationPipe } from 'nestjs-zod';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import {
  verifySignature,
  WebhookDispatcherService,
} from '../../src/modules/public-api/public-api.public';
import { PrismaService } from '../../src/platform/database/prisma.service';
import { AllExceptionsFilter } from '../../src/platform/http/all-exceptions.filter';
import { applyGlobalPrefix } from '../../src/platform/http/global-prefix';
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

interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

/**
 * The Open API end to end, against a real database: keys and scopes, the staff write
 * access flag, rate limits, idempotent POSTs, the request log, and signed webhooks
 * delivered to a real HTTP server.
 */
describe('Open API (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let dispatcher: WebhookDispatcherService;
  let http: () => request.SuperTest<request.Test>;

  // A local receiver: answers 200 on /ok and 500 on /fail.
  let receiver: Server;
  let receiverUrl: string;
  const received: Received[] = [];

  const runId = Date.now();
  const owner = { email: `api-owner-${runId}@test.dev`, token: '' };
  const other = { email: `api-other-${runId}@test.dev`, token: '' };
  const creator = { email: `api-creator-${runId}@test.dev`, token: '', userId: '' };
  let organizationId = '';
  let otherOrganizationId = '';
  let otherCampaignId = '';
  let readKey = '';
  let readKeyId = '';
  let writeKey = '';
  let staffToken = '';

  const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

  const signIn = async (email: string, userType?: 'BRAND_USER' | 'CREATOR'): Promise<string> => {
    await http().post('/v1/auth/email/code').send({ email }).expect(200);
    const verified = await http()
      .post('/v1/auth/email/code/verify')
      .send({ email, code: sentCodes.get(email), userType })
      .expect(200);
    return verified.body.accessToken as string;
  };

  const campaignBody = (title: string): Record<string, unknown> => ({
    title,
    description: 'Promote the winter line.',
    platform: 'TIKTOK',
    visibility: 'PUBLIC',
    startDate: '2026-01-01',
    endDate: '2027-03-01',
    currencyCode: 'USD',
    budgetAmount: 100000,
    rewardType: 'FIXED_PER_ITEM',
    rewardAmount: 5000,
  });

  const createKey = async (scopes: string[]): Promise<request.Response> =>
    http()
      .post(`/v1/organizations/${organizationId}/api-keys`)
      .set(auth(owner.token))
      .send({ name: `Key ${scopes.join(' ')}`, scopes });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider('PaymentGatewayPort')
      .useValue(fakePaymentGateway)
      .overrideProvider(Mailer)
      .useValue(fakeMailer)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    applyGlobalPrefix(app);
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    dispatcher = app.get(WebhookDispatcherService);
    http = () => request(app.getHttpServer()) as unknown as request.SuperTest<request.Test>;

    receiver = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.statusCode = req.url === '/fail' ? 500 : 200;
        res.end(req.url === '/fail' ? 'receiver is down' : 'ok');
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;

    owner.token = await signIn(owner.email, 'BRAND_USER');
    other.token = await signIn(other.email, 'BRAND_USER');
    creator.token = await signIn(creator.email, 'CREATOR');
    creator.userId = (await http().get('/v1/me').set(auth(creator.token))).body.id;
    await http()
      .post('/v1/creator-profile')
      .set(auth(creator.token))
      .send({ displayName: 'Api Creator', username: `api.creator.${runId}`, country: 'SA' })
      .expect(201);

    organizationId = (
      await http()
        .post('/v1/organizations')
        .set(auth(owner.token))
        .send({ name: `Api Brand ${runId}` })
        .expect(201)
    ).body.id;
    otherOrganizationId = (
      await http()
        .post('/v1/organizations')
        .set(auth(other.token))
        .send({ name: `Other Brand ${runId}` })
        .expect(201)
    ).body.id;
    otherCampaignId = (
      await http()
        .post(`/v1/organizations/${otherOrganizationId}/campaigns`)
        .set(auth(other.token))
        .send(campaignBody('Not yours'))
        .expect(201)
    ).body.id;

    const staffEmail = `api-staff-${runId}@test.dev`;
    await prisma.staffAccount.create({ data: { email: staffEmail, role: 'ADMINISTRATOR' } });
    await http().post('/v1/admin/auth/code').send({ email: staffEmail }).expect(200);
    staffToken = (
      await http()
        .post('/v1/admin/auth/code/verify')
        .send({ email: staffEmail, code: sentCodes.get(staffEmail) })
        .expect(200)
    ).body.accessToken as string;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    await app.close();
  });

  describe('keys and scopes', () => {
    it('issues a read key shown once, starting with zk_live_', async () => {
      const created = await createKey([
        'campaigns:read',
        'submissions:read',
        'analytics:read',
        'creators:read',
        'webhooks:manage',
      ]);
      expect(created.status).toBe(201);
      readKey = created.body.plaintext;
      readKeyId = created.body.apiKey.id;
      expect(readKey).toMatch(/^zk_live_/);
      expect(created.body.apiKey.keyHash).toBeUndefined();

      const listed = await http()
        .get(`/v1/organizations/${organizationId}/api-keys`)
        .set(auth(owner.token))
        .expect(200);
      expect(JSON.stringify(listed.body)).not.toContain(readKey);
    });

    it('refuses unknown scopes and write scopes without staff write access', async () => {
      expect((await createKey(['wallet:topup'])).status).toBe(400);
      const write = await createKey(['campaigns:write']);
      expect([write.status, write.body.code]).toEqual([403, 'API_WRITE_ACCESS_REQUIRED']);
      const access = await http()
        .get(`/v1/organizations/${organizationId}/api-access`)
        .set(auth(owner.token))
        .expect(200);
      expect(access.body).toMatchObject({ writeAccess: false, requestsPerMinute: 60 });
    });

    it('only lets an owner manage keys', async () => {
      await http()
        .get(`/v1/organizations/${organizationId}/api-keys`)
        .set(auth(other.token))
        .expect(403);
    });

    it('serves /public/v1 with a key and refuses calls without one', async () => {
      const me = await http().get('/public/v1/me').set(auth(readKey)).expect(200);
      expect(me.body).toMatchObject({
        object: 'api_key',
        organization: { id: organizationId },
        requestsPerMinute: 60,
      });
      expect(me.headers['x-ratelimit-limit']).toBe('60');

      const none = await http().get('/public/v1/campaigns').expect(401);
      expect(none.body.code).toBe('INVALID_API_KEY');
      await http().get('/public/v1/campaigns').set(auth('zk_live_nope_nope')).expect(401);
      // A user session is not an API key.
      await http().get('/public/v1/campaigns').set(auth(owner.token)).expect(401);
    });

    it('enforces scopes per route', async () => {
      const create = await http()
        .post('/public/v1/campaigns')
        .set(auth(readKey))
        .send(campaignBody('Nope'));
      expect([create.status, create.body.code]).toEqual([403, 'INSUFFICIENT_SCOPE']);
    });

    it('lets staff switch on write access, then write keys work', async () => {
      // A brand session cannot reach the staff toggle.
      await http()
        .put(`/v1/admin/organizations/${organizationId}/api-access`)
        .set(auth(owner.token))
        .send({ writeAccess: true })
        .expect(403);
      const toggled = await http()
        .put(`/v1/admin/organizations/${organizationId}/api-access`)
        .set(auth(staffToken))
        .send({ writeAccess: true })
        .expect(200);
      expect(toggled.body).toMatchObject({ writeAccess: true, enterpriseLimits: false });

      const created = await createKey(['campaigns:read', 'campaigns:write', 'submissions:review']);
      expect(created.status).toBe(201);
      writeKey = created.body.plaintext;
    });
  });

  describe('campaigns', () => {
    let draftId = '';

    it('creates a draft once per Idempotency-Key', async () => {
      const first = await http()
        .post('/public/v1/campaigns')
        .set(auth(writeKey))
        .set('Idempotency-Key', `create-${runId}`)
        .send(campaignBody('Winter Drop'));
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({
        object: 'campaign',
        status: 'DRAFT',
        title: 'Winter Drop',
      });
      draftId = first.body.id;

      const retry = await http()
        .post('/public/v1/campaigns')
        .set(auth(writeKey))
        .set('Idempotency-Key', `create-${runId}`)
        .send(campaignBody('Winter Drop'));
      expect(retry.status).toBe(201);
      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(retry.body).toEqual(first.body);
      expect(await prisma.campaign.count({ where: { organizationId, title: 'Winter Drop' } })).toBe(
        1,
      );

      const reused = await http()
        .post('/public/v1/campaigns')
        .set(auth(writeKey))
        .set('Idempotency-Key', `create-${runId}`)
        .send(campaignBody('Something else'));
      expect([reused.status, reused.body.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    });

    it('forgets the key when the request fails, so a corrected retry runs', async () => {
      const bad = await http()
        .post('/public/v1/campaigns')
        .set(auth(writeKey))
        .set('Idempotency-Key', `bad-${runId}`)
        .send({ ...campaignBody('Bad'), endDate: '2025-01-01' });
      expect(bad.status).toBe(400);
      expect(await prisma.apiIdempotencyKey.count({ where: { key: `bad-${runId}` } })).toBe(0);
    });

    it('lists, reads and edits drafts of its own organization only', async () => {
      const list = await http().get('/public/v1/campaigns').set(auth(readKey)).expect(200);
      expect(list.body).toMatchObject({ object: 'list', total: 1, hasMore: false });
      expect(list.body.data[0]).toMatchObject({ id: draftId, submissionCount: 0 });
      expect(list.body.data[0].createdByUserId).toBeUndefined();

      const edited = await http()
        .patch(`/public/v1/campaigns/${draftId}`)
        .set(auth(writeKey))
        .send({ title: 'Winter Drop 2' })
        .expect(200);
      expect(edited.body.title).toBe('Winter Drop 2');

      // Another organization's campaign is invisible, even though the ids are valid.
      const foreign = await http()
        .get(`/public/v1/campaigns/${otherCampaignId}`)
        .set(auth(readKey))
        .expect(404);
      expect(foreign.body.code).toBe('NOT_FOUND');
      await http()
        .patch(`/public/v1/campaigns/${otherCampaignId}`)
        .set(auth(writeKey))
        .send({ title: 'Hijack' })
        .expect(404);
    });

    it('has no publish route: money moves only through hosted checkout', async () => {
      await http().post(`/public/v1/campaigns/${draftId}/publish`).set(auth(writeKey)).expect(404);
    });
  });

  describe('webhooks', () => {
    let secret = '';
    let campaignId = '';
    let submissionId = '';

    it('registers an endpoint and returns its signing secret once', async () => {
      const created = await http()
        .post('/public/v1/webhooks')
        .set(auth(readKey))
        .send({
          url: `${receiverUrl}/ok`,
          events: [
            'campaign.published',
            'campaign.closed',
            'submission.created',
            'submission.approved',
          ],
        });
      expect(created.status).toBe(201);
      secret = created.body.secret;
      expect(secret).toMatch(/^whsec_/);
      const listed = await http().get('/public/v1/webhooks').set(auth(readKey)).expect(200);
      expect(listed.body[0].secret).toBeUndefined();

      await http()
        .post('/public/v1/webhooks')
        .set(auth(readKey))
        .send({ url: `${receiverUrl}/ok`, events: ['wallet.topped_up'] })
        .expect(400);
    });

    it('sends signed campaign.published, submission.created and submission.approved events', async () => {
      campaignId = (
        await http()
          .post('/public/v1/campaigns')
          .set(auth(writeKey))
          .send(campaignBody('Signed Launch'))
          .expect(201)
      ).body.id;
      await http()
        .post(`/v1/campaigns/${campaignId}/funding`)
        .set(auth(owner.token))
        .send({ amountMinor: 100000 })
        .expect(201);
      fakePaymentGateway.parseWebhookEvent.mockReturnValueOnce({
        kind: 'FUNDING_SUCCEEDED',
        reference: checkoutReferences.at(-1),
      });
      await http()
        .post('/v1/webhooks/stripe')
        .set('stripe-signature', 't=1,v1=fake')
        .set('Content-Type', 'application/json')
        .send({})
        .expect(204);
      await http().post(`/v1/campaigns/${campaignId}/publish`).set(auth(owner.token)).expect(200);

      submissionId = (
        await http()
          .post(`/v1/campaigns/${campaignId}/submissions`)
          .set(auth(creator.token))
          .send({
            contentType: 'LINK',
            posts: [{ platform: 'TIKTOK', url: `https://www.tiktok.com/@api/video/${runId}` }],
            acceptedTerms: true,
          })
          .expect((response) =>
            expect([response.status, response.body]).toEqual([201, expect.anything()]),
          )
      ).body.id;

      const reviewed = await http()
        .post(`/public/v1/submissions/${submissionId}/review`)
        .set(auth(writeKey))
        .send({ decision: 'APPROVED' })
        .expect(200);
      expect(reviewed.body).toMatchObject({ object: 'submission', status: 'APPROVED' });

      received.length = 0;
      expect(await dispatcher.runDue()).toBe(3);
      const events = received.map((delivery) => JSON.parse(delivery.body) as { type: string });
      expect(events.map((event) => event.type)).toEqual([
        'campaign.published',
        'submission.created',
        'submission.approved',
      ]);
      for (const delivery of received) {
        const header = delivery.headers['zeyoo-signature'] as string;
        expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
        expect(verifySignature(secret, header, delivery.body)).toBe(true);
        expect(verifySignature('whsec_wrong', header, delivery.body)).toBe(false);
      }
      expect(JSON.parse(received[1].body)).toMatchObject({
        organizationId,
        data: { id: submissionId, campaignId, creatorUserId: creator.userId },
      });

      const log = await http()
        .get(`/v1/organizations/${organizationId}/webhooks/deliveries`)
        .set(auth(owner.token))
        .expect(200);
      expect(
        log.body.items.filter((row: { status: string }) => row.status === 'SUCCEEDED'),
      ).toHaveLength(3);
    });

    it('reads submissions and creators without contact details', async () => {
      const list = await http()
        .get(`/public/v1/campaigns/${campaignId}/submissions`)
        .set(auth(readKey))
        .expect(200);
      expect(list.body.data[0]).toMatchObject({
        id: submissionId,
        creator: { displayName: 'Api Creator' },
      });

      const profile = await http()
        .get(`/public/v1/creators/${creator.userId}`)
        .set(auth(readKey))
        .expect(200);
      expect(profile.body).toMatchObject({ object: 'creator', username: `api.creator.${runId}` });
      expect(JSON.stringify(profile.body)).not.toContain(creator.email);
      expect(profile.body).not.toHaveProperty('email');
      expect(profile.body).not.toHaveProperty('phone');

      await http().get(`/public/v1/campaigns/${campaignId}/report`).set(auth(readKey)).expect(200);
      await http().get('/public/v1/performance').set(auth(readKey)).expect(200);
    });

    it('retries a failing endpoint with growing gaps and shows it in the log', async () => {
      const failing = await http()
        .post(`/v1/organizations/${organizationId}/webhooks`)
        .set(auth(owner.token))
        .send({ url: `${receiverUrl}/fail`, events: ['campaign.closed'] })
        .expect(201);
      await http().post(`/v1/campaigns/${campaignId}/close`).set(auth(owner.token)).expect(200);

      received.length = 0;
      await dispatcher.runDue();
      expect(received).toHaveLength(2); // one to /ok, one to /fail
      const delivery = await prisma.webhookDelivery.findFirstOrThrow({
        where: { endpointId: failing.body.id },
      });
      expect(delivery).toMatchObject({
        status: 'PENDING',
        attempts: 1,
        responseStatus: 500,
        lastError: 'receiver is down',
      });
      const gap = (delivery.nextAttemptAt as Date).getTime() - delivery.createdAt.getTime();
      expect(gap).toBe(60 * 1000);

      // Not due yet: nothing is sent again until the next slot.
      received.length = 0;
      await dispatcher.runDue();
      expect(received).toHaveLength(0);

      // Past the 24 hours, the next failure gives up.
      await prisma.webhookDelivery.update({
        where: { id: delivery.id },
        data: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000), nextAttemptAt: new Date() },
      });
      await dispatcher.runDue();
      expect(
        await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: delivery.id } }),
      ).toMatchObject({ status: 'FAILED', attempts: 2 });

      const failed = await http()
        .get(`/v1/organizations/${organizationId}/webhooks/deliveries?status=FAILED`)
        .set(auth(owner.token))
        .expect(200);
      expect(failed.body.items.map((row: { id: string }) => row.id)).toContain(delivery.id);
    });

    it('sends a signed test ping on request', async () => {
      const [endpoint] = (
        await http()
          .get(`/v1/organizations/${organizationId}/webhooks`)
          .set(auth(owner.token))
          .expect(200)
      ).body.filter((row: { url: string }) => row.url.endsWith('/ok'));
      await http()
        .post(`/v1/organizations/${organizationId}/webhooks/${endpoint.id}/test`)
        .set(auth(owner.token))
        .expect(202);
      received.length = 0;
      await dispatcher.runDue();
      expect(JSON.parse(received[0].body)).toMatchObject({ type: 'ping' });
      expect(
        verifySignature(secret, received[0].headers['zeyoo-signature'] as string, received[0].body),
      ).toBe(true);
    });
  });

  describe('limits, log and revocation', () => {
    it('returns 429 with Retry-After once a key passes 60 requests a minute', async () => {
      const windowStart = new Date(Math.floor(Date.now() / 60000) * 60000);
      await prisma.apiRateWindow.upsert({
        where: { apiKeyId_windowStart: { apiKeyId: readKeyId, windowStart } },
        create: { apiKeyId: readKeyId, windowStart, count: 60 },
        update: { count: 60 },
      });
      const limited = await http().get('/public/v1/me').set(auth(readKey));
      // The window may roll over between the upsert and the call; then it is a fresh minute.
      if (Math.floor(Date.now() / 60000) * 60000 === windowStart.getTime()) {
        expect(limited.status).toBe(429);
        expect(limited.body.code).toBe('RATE_LIMITED');
        expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
        expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(60);
      }

      // Enterprise limits raise the ceiling to 600.
      await http()
        .put(`/v1/admin/organizations/${organizationId}/api-access`)
        .set(auth(staffToken))
        .send({ enterpriseLimits: true })
        .expect(200);
      const ok = await http().get('/public/v1/me').set(auth(readKey)).expect(200);
      expect(ok.headers['x-ratelimit-limit']).toBe('600');
    });

    it('logs every call with key, route and status, and staff can read it', async () => {
      const logged = await prisma.apiRequestLog.findMany({ where: { apiKeyId: readKeyId } });
      expect(logged.length).toBeGreaterThan(5);
      expect(logged).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ route: '/public/v1/campaigns/:campaignId', status: 404 }),
          expect.objectContaining({ route: '/public/v1/campaigns', method: 'POST', status: 403 }),
        ]),
      );
      const staffView = await http()
        .get(`/v1/admin/api-keys/${readKeyId}/requests`)
        .set(auth(staffToken))
        .expect(200);
      // Calls are logged after the response is sent, so the last one may land in between.
      expect(staffView.body.total).toBeGreaterThanOrEqual(logged.length);
    });

    it('lets staff list and revoke any key; revoked keys stop working', async () => {
      const keys = await http()
        .get(`/v1/admin/api-keys?organizationId=${organizationId}&status=active`)
        .set(auth(staffToken))
        .expect(200);
      expect(keys.body.items.length).toBe(2);
      expect(keys.body.items[0]).toMatchObject({ organizationName: `Api Brand ${runId}` });
      expect(keys.body.items[0].keyHash).toBeUndefined();

      await http().post(`/v1/admin/api-keys/${readKeyId}/revoke`).set(auth(staffToken)).expect(204);
      await http().get('/public/v1/me').set(auth(readKey)).expect(401);
    });

    it('lets the owner revoke a key from Settings', async () => {
      const keys = await http()
        .get(`/v1/organizations/${organizationId}/api-keys`)
        .set(auth(owner.token))
        .expect(200);
      const live = keys.body.find((key: { revokedAt: string | null }) => key.revokedAt === null);
      await http()
        .delete(`/v1/organizations/${organizationId}/api-keys/${live.id}`)
        .set(auth(owner.token))
        .expect(204);
      await http().get('/public/v1/me').set(auth(writeKey)).expect(401);
    });
  });
});
