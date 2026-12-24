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
import { encodeGeohash } from '../../src/modules/nearby/domain/geohash';
import { NearbyService } from '../../src/modules/nearby/nearby.public';
import { PrismaService } from '../../src/platform/database/prisma.service';
import { AllExceptionsFilter } from '../../src/platform/http/all-exceptions.filter';
import { Area, AreaSearch, AreaSuggestion } from '../../src/platform/geo';
import { Mailer } from '../../src/platform/mail';

const sentCodes = new Map<string, string>();
const fakeMailer = {
  sendSignInCode: jest.fn().mockImplementation((to: string, code: string) => {
    sentCodes.set(to, code);
    return Promise.resolve();
  }),
  sendNotification: jest.fn().mockResolvedValue(undefined),
};

const OLAYA_PLACE_ID = 'ChIJ_e2e_olaya_district';
// Google, as far as the API can tell. Searching "jeddah" stands in for an outage.
const fakeAreas: AreaSearch = {
  enabled: true,
  suggest: (input: string): Promise<AreaSuggestion[]> =>
    input === 'jeddah'
      ? Promise.reject(new Error('Google is down'))
      : Promise.resolve([{ placeId: OLAYA_PLACE_ID, name: 'Al Olaya', detail: 'Riyadh' }]),
  resolve: (placeId: string): Promise<Area | null> =>
    Promise.resolve(
      placeId === OLAYA_PLACE_ID
        ? {
            placeId,
            nameEn: 'Al Olaya, Riyadh',
            nameAr: 'العليا، الرياض',
            countryCode: 'SA',
            ...OLAYA,
          }
        : null,
    ),
};

// Two branches in Riyadh's Olaya district, and one in Jeddah (~850 km away).
const OLAYA = { lat: 24.6911, lng: 46.6853 };
const KINGDOM_CENTRE = { lat: 24.7114, lng: 46.6744 };
const JEDDAH_CORNICHE = { lat: 21.5433, lng: 39.1728 };

/**
 * Nearby campaigns end to end against a real PostGIS database: a brand pins campaigns
 * to places, creators share a coarse location or a home city, the Nearby feed sorts by
 * distance, Local-only campaigns gate joining behind a location check, alerts go out at
 * most once a day, and "forget my location" and account deletion erase the rows.
 */
describe('Nearby campaigns (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let nearby: NearbyService;
  let http: () => request.SuperTest<request.Test>;

  const runId = Date.now();
  const brand = { email: `near-brand-${runId}@test.dev`, token: '' };
  const riyadhCreator = { email: `near-ruh-${runId}@test.dev`, token: '', userId: '' };
  const jeddahCreator = { email: `near-jed-${runId}@test.dev`, token: '', userId: '' };

  let organizationId: string;
  let localOnlyId: string;
  let jeddahId: string;
  let onlineId: string;

  const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

  const signIn = async (email: string, userType: 'BRAND_USER' | 'CREATOR'): Promise<string> => {
    const sent = await http().post('/v1/auth/email/code').send({ email });
    expect([sent.status, sent.body]).toEqual([200, expect.anything()]);
    const verified = await http()
      .post('/v1/auth/email/code/verify')
      .send({ email, code: sentCodes.get(email), userType })
      .expect(200);
    return verified.body.accessToken as string;
  };

  const createCampaign = async (title: string, localOnly = false): Promise<string> =>
    (
      await http()
        .post(`/v1/organizations/${organizationId}/campaigns`)
        .set(auth(brand.token))
        .send({
          title,
          description: 'Visit a branch and post a short video.',
          platforms: ['TIKTOK'],
          endDate: '2027-06-30',
          currencyCode: 'USD',
          budgetAmount: 100_000,
          rewardType: 'FIXED_PER_ITEM',
          rewardAmount: 5_000,
          localOnly,
        })
        .expect(201)
    ).body.id as string;

  const place = (
    label: string,
    at: { lat: number; lng: number },
    radiusKm: number,
  ): { label: string; address: string; lat: number; lng: number; radiusMeters: number } => ({
    label,
    address: `${label}, Saudi Arabia`,
    ...at,
    radiusMeters: radiusKm * 1000,
  });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(Mailer)
      .useValue(fakeMailer)
      .overrideProvider(AreaSearch)
      .useValue(fakeAreas)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    nearby = app.get(NearbyService);
    http = () => request(app.getHttpServer()) as unknown as request.SuperTest<request.Test>;

    brand.token = await signIn(brand.email, 'BRAND_USER');
    for (const creator of [riyadhCreator, jeddahCreator]) {
      creator.token = await signIn(creator.email, 'CREATOR');
      creator.userId = (await http().get('/v1/me').set(auth(creator.token))).body.id;
    }
    organizationId = (
      await http()
        .post('/v1/organizations')
        .set(auth(brand.token))
        .send({ name: `Olaya Coffee ${runId}` })
        .expect(201)
    ).body.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('refuses to publish a Local-only campaign without a place', async () => {
    localOnlyId = await createCampaign('Olaya branch opening', true);
    const refused = await http()
      .post(`/v1/campaigns/${localOnlyId}/publish`)
      .set(auth(brand.token))
      .expect(409);
    expect(refused.body.message).toMatch(/at least one place/);
  });

  it('lets the brand pin campaigns to places with a fixed set of radii', async () => {
    await http()
      .put(`/v1/campaigns/${localOnlyId}/places`)
      .set(auth(brand.token))
      .send({ places: [{ ...place('Olaya', OLAYA, 5), radiusMeters: 3000 }] })
      .expect(400);
    await http()
      .put(`/v1/campaigns/${localOnlyId}/places`)
      .set(auth(brand.token))
      .send({ places: Array.from({ length: 21 }, (_, i) => place(`Branch ${i}`, OLAYA, 1)) })
      .expect(400);
    // A creator cannot change a brand's places.
    await http()
      .put(`/v1/campaigns/${localOnlyId}/places`)
      .set(auth(riyadhCreator.token))
      .send({ places: [place('Olaya', OLAYA, 5)] })
      .expect(403);

    const saved = await http()
      .put(`/v1/campaigns/${localOnlyId}/places`)
      .set(auth(brand.token))
      .send({ places: [place('Olaya', OLAYA, 5), place('Kingdom Centre', KINGDOM_CENTRE, 1)] })
      .expect(200);
    expect(saved.body).toMatchObject({ localOnly: true, places: [{ label: 'Olaya' }, {}] });

    // The database derives the geography point from lat/lng.
    const [row] = await prisma.$queryRaw<{ lat: number; lng: number }[]>`
      SELECT ST_Y(point::geometry) AS lat, ST_X(point::geometry) AS lng
      FROM campaign_places WHERE "campaignId" = ${localOnlyId}::uuid AND label = 'Olaya'`;
    expect(row.lat).toBeCloseTo(OLAYA.lat, 4);
    expect(row.lng).toBeCloseTo(OLAYA.lng, 4);

    jeddahId = await createCampaign('Corniche pop-up');
    await http()
      .put(`/v1/campaigns/${jeddahId}/places`)
      .set(auth(brand.token))
      .send({ places: [place('Corniche', JEDDAH_CORNICHE, 25)] })
      .expect(200);
    onlineId = await createCampaign('Online only');

    // Funding is covered by the payments suite; here the campaigns simply go live.
    await prisma.campaign.updateMany({
      where: { id: { in: [localOnlyId, jeddahId, onlineId] } },
      data: { status: 'PUBLISHED', publishedAt: new Date() },
    });
  });

  it('asks for a location before showing Nearby, and refuses a mocked one', async () => {
    const missing = await http()
      .get('/v1/nearby/campaigns')
      .set(auth(riyadhCreator.token))
      .expect(409);
    expect(missing.body.code).toBe('LOCATION_REQUIRED');

    const mocked = await http()
      .put('/v1/me/location')
      .set(auth(riyadhCreator.token))
      .send({ source: 'DEVICE', geohash: encodeGeohash(OLAYA.lat, OLAYA.lng), mocked: true })
      .expect(422);
    expect(mocked.body.code).toBe('MOCK_LOCATION');

    // Anything finer than 5 characters is refused: the server only takes the coarse cell.
    await http()
      .put('/v1/me/location')
      .set(auth(riyadhCreator.token))
      .send({ source: 'DEVICE', geohash: encodeGeohash(OLAYA.lat, OLAYA.lng, 7) })
      .expect(400);
  });

  it('lists campaigns within range, nearest first, with a rounded distance', async () => {
    const saved = await http()
      .put('/v1/me/location')
      .set(auth(riyadhCreator.token))
      .send({ source: 'DEVICE', geohash: encodeGeohash(24.7, 46.68), rangeKm: 10 })
      .expect(200);
    expect(saved.body).toMatchObject({ saved: true, source: 'DEVICE', rangeKm: 10 });
    expect(JSON.stringify(saved.body)).not.toContain(encodeGeohash(24.7, 46.68));

    const feed = await http()
      .get('/v1/nearby/campaigns')
      .set(auth(riyadhCreator.token))
      .expect(200);
    const ids = feed.body.campaigns.map((campaign: { id: string }) => campaign.id);
    expect(ids).toContain(localOnlyId);
    expect(ids).not.toContain(jeddahId);
    expect(ids).not.toContain(onlineId);
    const local = feed.body.campaigns.find((c: { id: string }) => c.id === localOnlyId);
    expect(local).toMatchObject({
      localOnly: true,
      inArea: true,
      organization: { name: expect.any(String) },
    });
    expect(Number.isInteger(local.approxDistanceKm)).toBe(true);
    expect(local.approxDistanceKm).toBeLessThanOrEqual(3);

    // Distances in the feed never go down as the list goes on.
    const distances = feed.body.campaigns.map(
      (c: { approxDistanceKm: number }) => c.approxDistanceKm,
    );
    expect([...distances].sort((a, b) => a - b)).toEqual(distances);
  });

  it('shows Local-only campaigns to creators elsewhere, marked not in their area', async () => {
    await http()
      .put('/v1/me/location')
      .set(auth(jeddahCreator.token))
      .send({ source: 'CITY', cityId: 'jeddah', rangeKm: 50 })
      .expect(200);

    const feed = await http()
      .get('/v1/nearby/campaigns')
      .set(auth(jeddahCreator.token))
      .expect(200);
    const ids = feed.body.campaigns.map((campaign: { id: string }) => campaign.id);
    expect(ids).toContain(jeddahId);
    expect(ids).not.toContain(localOnlyId);
    expect(feed.body.city).toMatchObject({ id: 'jeddah', nameAr: 'جدة' });

    const discover = await http()
      .get('/v1/campaigns/discover')
      .set(auth(jeddahCreator.token))
      .expect(200);
    expect(discover.body.find((c: { id: string }) => c.id === localOnlyId)).toMatchObject({
      localOnly: true,
    });

    const places = await http()
      .get(`/v1/campaigns/${localOnlyId}/places`)
      .set(auth(jeddahCreator.token))
      .expect(200);
    expect(places.body).toMatchObject({ localOnly: true, inArea: false });
    expect(places.body.places).toHaveLength(2);
  });

  it('refuses to join from outside the area, at most 5 failed checks a day', async () => {
    const refused = await http()
      .post(`/v1/campaigns/${localOnlyId}/applications`)
      .set(auth(jeddahCreator.token))
      .send({ acceptedTerms: true })
      .expect(403);
    expect(refused.body.code).toBe('LOCAL_CHECK_REQUIRED');

    for (let attempt = 1; attempt <= 5; attempt++) {
      const check = await http()
        .post(`/v1/campaigns/${localOnlyId}/local-check`)
        .set(auth(jeddahCreator.token))
        .send({})
        .expect(200);
      expect(check.body).toMatchObject({
        passed: false,
        reason: 'OUT_OF_AREA',
        attemptsLeft: 5 - attempt,
      });
    }
    await http()
      .post(`/v1/campaigns/${localOnlyId}/local-check`)
      .set(auth(jeddahCreator.token))
      .send({})
      .expect(429);

    // Only the outcome is kept, never the location that was checked.
    const checks = await prisma.nearbyJoinCheck.findMany({
      where: { userId: jeddahCreator.userId },
    });
    expect(checks).toHaveLength(5);
    expect(Object.keys(checks[0]).sort()).toEqual([
      'campaignId',
      'createdAt',
      'id',
      'passed',
      'userId',
    ]);
  });

  it('lets a creator inside a place join after a fresh check', async () => {
    const mocked = await http()
      .post(`/v1/campaigns/${localOnlyId}/local-check`)
      .set(auth(riyadhCreator.token))
      .send({ geohash: encodeGeohash(OLAYA.lat, OLAYA.lng), mocked: true })
      .expect(200);
    expect(mocked.body).toMatchObject({ passed: false, reason: 'MOCKED' });

    const passed = await http()
      .post(`/v1/campaigns/${localOnlyId}/local-check`)
      .set(auth(riyadhCreator.token))
      .send({ geohash: encodeGeohash(OLAYA.lat, OLAYA.lng) })
      .expect(200);
    expect(passed.body).toMatchObject({ passed: true, reason: 'IN_AREA', attemptsLeft: 4 });

    await http()
      .post(`/v1/campaigns/${localOnlyId}/applications`)
      .set(auth(riyadhCreator.token))
      .send({ acceptedTerms: true })
      .expect(201);

    // Campaigns that aren't Local-only need no check.
    await http()
      .post(`/v1/campaigns/${jeddahId}/applications`)
      .set(auth(riyadhCreator.token))
      .send({ acceptedTerms: true })
      .expect(201);
  });

  it('searches cities and districts, and measures from the one chosen', async () => {
    const found = await http()
      .get('/v1/nearby/areas?q=olaya')
      .set(auth(riyadhCreator.token))
      .expect(200);
    expect(found.body).toEqual({
      provider: 'GOOGLE',
      results: [{ cityId: null, placeId: OLAYA_PLACE_ID, name: 'Al Olaya', detail: 'Riyadh' }],
    });
    // With Google down, the built-in list answers.
    const listed = await http()
      .get('/v1/nearby/areas?q=jeddah&lang=ar')
      .set(auth(riyadhCreator.token))
      .expect(200);
    expect(listed.body).toMatchObject({
      provider: 'LIST',
      results: [{ cityId: 'jeddah', placeId: null, name: 'جدة' }],
    });

    const before = await prisma.creatorLocation.findUniqueOrThrow({
      where: { userId: riyadhCreator.userId },
    });
    const saved = await http()
      .put('/v1/me/location')
      .set(auth(riyadhCreator.token))
      .send({ source: 'CITY', placeId: OLAYA_PLACE_ID })
      .expect(200);
    expect(saved.body).toMatchObject({ source: 'CITY', city: { nameEn: 'Al Olaya, Riyadh' } });
    const feed = await http()
      .get('/v1/nearby/campaigns?rangeKm=5')
      .set(auth(riyadhCreator.token))
      .expect(200);
    expect(feed.body.city.nameAr).toBe('العليا، الرياض');
    expect(feed.body.campaigns.length).toBeGreaterThan(0);

    await http()
      .put('/v1/me/location')
      .set(auth(riyadhCreator.token))
      .send({ source: 'CITY', placeId: 'ChIJ_not_an_area' })
      .expect(404);
    await http()
      .put('/v1/me/location')
      .set(auth(riyadhCreator.token))
      .send({ source: 'CITY' })
      .expect(400);

    // Back to the device's cell, which must drop the district's centre.
    await http()
      .put('/v1/me/location')
      .set(auth(riyadhCreator.token))
      .send({ source: 'DEVICE', geohash: before.geohash5 })
      .expect(200);
    const after = await prisma.creatorLocation.findUniqueOrThrow({
      where: { userId: riyadhCreator.userId },
    });
    expect(after).toMatchObject({ lat: null, lng: null, googlePlaceId: null });
  });

  it('sends one grouped alert a day to creators who opted in', async () => {
    await http()
      .patch('/v1/me/location')
      .set(auth(riyadhCreator.token))
      .send({ alertsEnabled: true })
      .expect(200);

    const firstRun = await nearby.sendAlerts();
    expect(firstRun).toBeGreaterThanOrEqual(1);
    const alerts = await prisma.notification.findMany({
      where: { userId: riyadhCreator.userId, type: 'NEARBY_CAMPAIGNS' },
    });
    expect(alerts).toHaveLength(1);
    // One new campaign links straight to it; several (other runs' data) group into Nearby.
    expect(alerts[0].title).toMatch(/near you$/);
    expect([`/creator/campaigns/${localOnlyId}`, '/creator/nearby']).toContain(alerts[0].link);

    // Another campaign published nearby the same day waits for tomorrow's alert.
    const later = await createCampaign('Second Olaya campaign');
    await http()
      .put(`/v1/campaigns/${later}/places`)
      .set(auth(brand.token))
      .send({ places: [place('Olaya', OLAYA, 5)] })
      .expect(200);
    await prisma.campaign.update({
      where: { id: later },
      data: { status: 'PUBLISHED', publishedAt: new Date() },
    });
    await nearby.sendAlerts();
    expect(
      await prisma.notification.count({
        where: { userId: riyadhCreator.userId, type: 'NEARBY_CAMPAIGNS' },
      }),
    ).toBe(1);

    // The Jeddah creator did not opt in.
    expect(
      await prisma.notification.count({
        where: { userId: jeddahCreator.userId, type: 'NEARBY_CAMPAIGNS' },
      }),
    ).toBe(0);
  });

  it('forgets the location on request', async () => {
    await http().delete('/v1/me/location').set(auth(riyadhCreator.token)).expect(204);
    const after = await http().get('/v1/me/location').set(auth(riyadhCreator.token)).expect(200);
    expect(after.body).toMatchObject({ saved: false, source: null });
    expect(await prisma.nearbyJoinCheck.count({ where: { userId: riyadhCreator.userId } })).toBe(0);
  });

  it('deletes location rows with the account', async () => {
    await http()
      .delete('/v1/me/account')
      .set(auth(jeddahCreator.token))
      .send({ confirmation: 'DELETE' })
      .expect(204);
    expect(await prisma.creatorLocation.count({ where: { userId: jeddahCreator.userId } })).toBe(0);
    expect(await prisma.nearbyJoinCheck.count({ where: { userId: jeddahCreator.userId } })).toBe(0);
  });
});
