process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? 'postgresql://zeyoo@127.0.0.1:5544/zeyoo?schema=public';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.JWT_ACCESS_SECRET = 'e2e-access-secret-value';
process.env.JWT_REFRESH_SECRET = 'e2e-refresh-secret-value';
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_dummy';
process.env.PAYMENTS_BYPASS_STRIPE = 'true';
process.env.APP_WEB_URL = 'http://localhost:3000';
process.env.R2_ACCOUNT_ID = 'e2e-account';
process.env.R2_ACCESS_KEY_ID = 'e2e-key';
process.env.R2_SECRET_ACCESS_KEY = 'e2e-secret';
process.env.R2_BUCKET = 'local';
process.env.PUBLIC_ASSET_BASE_URL = 'http://localhost:3999/local-assets';
process.env.SPEECH_PROVIDER = 'sample';

import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ZodValidationPipe } from 'nestjs-zod';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { ClipService } from '../../src/modules/clipping/clipping.public';
import { ImageStorage } from '../../src/modules/media/storage/image-storage';
import { MediaQueue } from '../../src/modules/media/media.public';
import { ViewSyncScheduler } from '../../src/modules/payments/application/view-sync.scheduler';
import { PrismaService } from '../../src/platform/database/prisma.service';
import { AllExceptionsFilter } from '../../src/platform/http/all-exceptions.filter';
import { Mailer } from '../../src/platform/mail';

const run = promisify(execFile);
const DAY = 24 * 60 * 60 * 1000;

const sentCodes = new Map<string, string>();
const fakeMailer = {
  sendSignInCode: jest.fn().mockImplementation((to: string, code: string) => {
    sentCodes.set(to, code);
    return Promise.resolve();
  }),
  sendNotification: jest.fn().mockResolvedValue(undefined),
};

/** What YouTube says about each post, by video id. */
const youtube = new Map<string, { views: number; caption: string }>();
const fakeYouTube = {
  platform: 'YOUTUBE',
  requiresCreatorToken: false,
  isConfigured: () => true,
  fetchMetrics: jest.fn().mockImplementation(({ postId }: { postId: string }) => {
    const { views, caption } = youtube.get(postId) ?? { views: 0, caption: '' };
    return Promise.resolve({
      views,
      likes: Math.round(views * 0.05),
      comments: Math.round(views * 0.005),
      shares: null,
      caption,
      durationSeconds: null,
      publishedAt: new Date(),
      capturedAt: new Date(),
    });
  }),
};

interface Person {
  email: string;
  token: string;
  userId: string;
}

/**
 * The clipping marketplace with real video work: a brand's library, the licence, "Find
 * clips", cutting, editing and exporting, the copy and caption checks, auto-approval, and
 * pay per clip with its minimum and caps. Needs ffmpeg.
 */
describe('Clipping (e2e)', () => {
  jest.setTimeout(120_000);

  let app: NestExpressApplication;
  let prisma: PrismaService;
  let queue: MediaQueue;
  let http: () => request.SuperTest<request.Test>;
  let organizationId: string;
  let folder: string;
  let website: Server;
  let websiteUrl: string;

  const runId = Date.now();
  const person = (name: string): Person => ({
    email: `clip-${name}-${runId}@test.dev`,
    token: '',
    userId: '',
  });
  const brand = person('brand');
  const nora = person('nora');
  const omar = person('omar');
  const staff = person('staff');
  const TAGS = '#ZeyooClips @zeyoo.app';

  let campaignId = '';
  let sourceId = '';
  let noraClipId = '';
  let noraSubmissionId = '';

  const auth = ({ token }: Person): Record<string, string> => ({ Authorization: `Bearer ${token}` });
  const get = (who: Person, path: string): request.Test => http().get(`/v1${path}`).set(auth(who));
  const post = (who: Person, path: string, body: object = {}): request.Test =>
    http().post(`/v1${path}`).set(auth(who)).send(body);
  const patch = (who: Person, path: string, body: object): request.Test =>
    http().patch(`/v1${path}`).set(auth(who)).send(body);

  const signIn = async (who: Person, userType: 'BRAND_USER' | 'CREATOR'): Promise<void> => {
    await http().post('/v1/auth/email/code').send({ email: who.email }).expect(200);
    const verified = await http()
      .post('/v1/auth/email/code/verify')
      .send({ email: who.email, code: sentCodes.get(who.email), userType })
      .expect(200);
    who.token = verified.body.accessToken as string;
    who.userId = (await get(who, '/me')).body.id as string;
  };

  const upload = async (who: Person, path: string, purpose: string): Promise<{ id: string; url: string }> => {
    const body = await readFile(path);
    const ticket = await post(who, '/media/uploads/videos', {
      contentType: 'video/mp4',
      size: body.length,
      purpose,
    }).expect(201);
    const url = ticket.body.url as string;
    await app.get(ImageStorage).put(url.split('/local-assets/')[1], body, 'video/mp4');
    await post(who, `/media/uploads/videos/${ticket.body.id}/complete`).expect(201);
    return { id: ticket.body.id as string, url };
  };

  /** A shot that hardly changes, like a podcast, with sound that does. */
  const makeVideo = async (name: string, seconds: number, seed: number): Promise<string> => {
    const path = join(folder, `${name}.mp4`);
    await run('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', `gradients=s=640x360:r=12:seed=${seed}:n=6:speed=0.0005:type=circular`,
      '-f', 'lavfi', '-i', "aevalsrc='0.4*sin(2*PI*t*(500+30*floor(mod(floor(t*5)*7919,17))+3*t))':s=16000",
      '-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', path,
    ]); // prettier-ignore
    return path;
  };

  const clippingCampaign = (extra: object = {}): object => ({
    title: `Podcast clips ${runId}`,
    description: 'Cut our podcast into short clips.',
    platforms: ['YOUTUBE'],
    contentType: 'CLIPPING',
    visibility: 'PUBLIC',
    endDate: new Date(Date.now() + 60 * DAY).toISOString().slice(0, 10),
    currencyCode: 'USD',
    budgetAmount: 100_000,
    rewardType: 'PER_VIEW',
    // $2.00 per 1,000 views.
    rewardAmount: 200,
    maxRewardPerClipAmount: 4_000,
    maxRewardPerCreatorAmount: 6_000,
    hashtags: ['ZeyooClips'],
    mentions: ['zeyoo.app'],
    ...extra,
  });

  const mine = async (who: Person): Promise<Record<string, never>[]> =>
    (await get(who, `/campaigns/${campaignId}/clipping`).expect(200)).body.clips;

  const submitted = async (who: Person, submissionId: string): Promise<Record<string, unknown>> =>
    (await mine(who)).find((clip) => clip.submissionId === submissionId) as Record<string, unknown>;

  const accrued = async (who: Person): Promise<number> =>
    (await prisma.creatorEarning.findFirst({ where: { campaignId, creatorUserId: who.userId } }))
      ?.accruedAmount ?? 0;

  /** The hourly job, as if a day had passed since anyone was last paid. */
  const nextDay = async (): Promise<void> => {
    await prisma.trackedPost.updateMany({
      where: { campaignId },
      data: { nextReadAt: new Date(0) },
    });
    await prisma.$executeRaw`UPDATE "creator_earnings" SET "updatedAt" = now() - interval '2 days' WHERE "campaignId" = ${campaignId}::uuid`;
    await app.get(ViewSyncScheduler).runOnce();
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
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
    queue = app.get(MediaQueue);
    http = () => request(app.getHttpServer()) as unknown as request.SuperTest<request.Test>;
    // Leftovers of an earlier run must not be worked on here.
    await prisma.mediaJob.deleteMany();

    folder = await mkdtemp(join(tmpdir(), 'zeyoo-clipping-e2e-'));
    for (const who of [nora, omar]) await signIn(who, 'CREATOR');
    await signIn(brand, 'BRAND_USER');
    await prisma.staffAccount.create({ data: { email: staff.email, role: 'SUPER_ADMIN' } });
    await http().post('/v1/admin/auth/code').send({ email: staff.email }).expect(200);
    staff.token = (
      await http()
        .post('/v1/admin/auth/code/verify')
        .send({ email: staff.email, code: sentCodes.get(staff.email) })
        .expect(200)
    ).body.accessToken;
    for (const [index, who] of [nora, omar].entries()) {
      await post(who, '/creator-profile', {
        displayName: `Clipper ${index}`,
        username: `clipper.${index}.${runId}`,
        country: 'SA',
      }).expect(201);
    }
    organizationId = (await post(brand, '/organizations', { name: `Clip Brand ${runId}` })).body.id;

    const video = await readFile(await makeVideo('linked', 20, 7));
    website = createServer((incoming, response) => {
      const isVideo = incoming.url === '/talk.mp4';
      response.setHeader('content-type', isVideo ? 'video/mp4' : 'text/html');
      response.end(isVideo ? video : '<p>A video page</p>');
    });
    await new Promise<void>((ready) => website.listen(0, '127.0.0.1', ready));
    websiteUrl = `http://127.0.0.1:${(website.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    website?.close();
    const files = await prisma.clip.findMany({ where: { campaignId: campaignId || undefined } });
    const storage = app.get(ImageStorage);
    for (const url of files.flatMap((clip) => [clip.playbackUrl, clip.exportUrl])) {
      if (url) await storage.remove(url.split('/local-assets/')[1]);
    }
    const uploads = await prisma.mediaAsset.findMany({
      where: { ownerUserId: { in: [brand, nora, omar].map(({ userId }) => userId) } },
    });
    for (const { sourceUrl } of uploads) await storage.remove(sourceUrl.split('/local-assets/')[1]);
    await rm(folder, { recursive: true, force: true });
    await app.close();
  });

  describe('setting up', () => {
    it('takes only per-view pay on platforms it can read', async () => {
      const path = `/organizations/${organizationId}/campaigns`;
      await post(brand, path, clippingCampaign({ rewardType: 'FIXED_PER_ITEM' })).expect(400);
      await post(brand, path, clippingCampaign({ platforms: ['SNAPCHAT'] })).expect(400);
      await post(brand, path, clippingCampaign({ maxRewardPerClipAmount: 9_000 })).expect(400);

      const created = await post(brand, path, clippingCampaign()).expect(201);
      campaignId = created.body.id;
      expect(created.body).toMatchObject({ minViewsPerClip: 5_000, autoApproveClips: false });
    });

    it('does not publish without a source video', async () => {
      await post(brand, `/campaigns/${campaignId}/funding`, { amountMinor: 100_000 }).expect(201);
      const refused = await post(brand, `/campaigns/${campaignId}/publish`).expect(409);
      expect(refused.body.code).toBe('CLIP_SOURCES_REQUIRED');
    });

    it('takes an uploaded video, copies a linked file and keeps any other link', async () => {
      const video = await upload(brand, await makeVideo('source', 100, 1), 'SOURCE');
      const path = `/campaigns/${campaignId}/sources`;
      sourceId = (await post(brand, path, { title: 'Episode 1', assetId: video.id }).expect(201)).body.id;
      await post(brand, path, { title: 'Linked file', url: `${websiteUrl}/talk.mp4` }).expect(201);
      await post(brand, path, { title: 'Watch page', url: `${websiteUrl}/watch` }).expect(201);
      await post(nora, path, { title: 'Mine', url: `${websiteUrl}/watch` }).expect(403);
      await queue.drain();

      const { body } = await get(brand, path).expect(200);
      expect(body).toMatchObject([
        { title: 'Episode 1', kind: 'VIDEO', status: 'READY', canFindClips: true },
        { title: 'Linked file', kind: 'VIDEO', status: 'READY' },
        { title: 'Watch page', kind: 'LINK', previewUrl: null, canFindClips: false },
      ]);
      expect(body[0].durationSeconds).toBeCloseTo(100, 0);
      await post(brand, `/campaigns/${campaignId}/publish`).expect(200);
    });
  });

  describe('clipping', () => {
    it('hands out footage only after the clipper agrees to the licence', async () => {
      const download = `/campaigns/${campaignId}/sources/${sourceId}/download`;
      const refused = await get(nora, download).expect(403);
      expect(refused.body.code).toBe('CLIP_LICENCE_REQUIRED');
      await post(nora, `/sources/${sourceId}/find-clips`).expect(403);

      for (const who of [nora, omar]) {
        await post(who, `/campaigns/${campaignId}/clip-licence`).expect(200);
      }
      expect((await get(nora, download).expect(200)).body.url).toContain('Episode%201.mp4');
      const view = (await get(nora, `/campaigns/${campaignId}/clipping`).expect(200)).body;
      expect(view).toMatchObject({
        licence: { agreed: true },
        terms: { minViewsPerClip: 5_000, requiredTags: ['#ZeyooClips', '@zeyoo.app'] },
        allowance: { available: true, usedMinutes: 0 },
      });
    });

    it('finds clips with captions and a post text, counting the minutes once', async () => {
      const started = await post(nora, `/sources/${sourceId}/find-clips`, { language: 'ar' });
      expect(started.status).toBe(202);
      await post(nora, `/sources/${sourceId}/find-clips`).expect(409);
      await queue.drain();

      const { body } = await get(nora, `/clip-projects/${started.body.id}`).expect(200);
      expect(body.stage).toBe('DONE');
      expect(body.clips.length).toBeGreaterThanOrEqual(3);
      for (const clip of body.clips) {
        expect(clip.endSeconds - clip.startSeconds).toBeGreaterThanOrEqual(15);
        expect(clip.preview.status).toBe('READY');
        expect(clip.words.length).toBeGreaterThan(10);
        expect(clip.postCaption).toContain('#ZeyooClips @zeyoo.app');
      }
      noraClipId = body.clips[0].id;
      await get(omar, `/clip-projects/${started.body.id}`).expect(404);

      await post(nora, `/sources/${sourceId}/find-clips`).expect(202);
      const { allowance } = (await get(nora, `/campaigns/${campaignId}/clipping`)).body;
      expect(allowance.usedMinutes).toBe(2);
      // The second run has nothing new to show, so its videos are not rendered.
      await prisma.mediaJob.deleteMany({ where: { status: 'QUEUED' } });
    });

    it('keeps fixed words through a trim and makes a new preview', async () => {
      const before = (await get(nora, `/clips/${noraClipId}`)).body;
      const fixed = before.words[5];
      const edited = await patch(nora, `/clips/${noraClipId}`, {
        words: [{ start: fixed.start, text: 'مصححة' }],
        captionStyle: 'HIGHLIGHT',
      }).expect(200);
      expect(edited.body.preview.status).toBe('PENDING');
      const trimmed = await patch(nora, `/clips/${noraClipId}`, {
        endSeconds: before.endSeconds - 2,
      }).expect(200);
      expect(trimmed.body.words[5].text).toBe('مصححة');
      await queue.drain();
      const after = (await get(nora, `/clips/${noraClipId}`)).body;
      expect(after.preview.status).toBe('READY');
      expect(after.preview.url).not.toBe(before.preview.url);
    });

    it('refuses cuts outside the video or outside the length limits', async () => {
      const cut = (startSeconds: number, endSeconds: number): request.Test =>
        post(nora, `/sources/${sourceId}/clips`, { startSeconds, endSeconds });
      await cut(0, 2).expect(400);
      await cut(0, 95).expect(400);
      await cut(90, 130).expect(400);
    });
  });

  describe('sending clips in', () => {
    const link = (id: string): object => ({
      posts: [{ platform: 'YOUTUBE', url: `https://www.youtube.com/watch?v=${id}` }],
    });

    it('checks the clip and leaves it for the brand', async () => {
      const path = `/campaigns/${campaignId}/submissions`;
      const body = { contentType: 'LINK', clipId: noraClipId, ...link('norafirst01') };
      await post(nora, path, body).expect(409);
      await post(nora, `/clips/${noraClipId}/export`).expect(202);
      await queue.drain();
      await get(nora, `/clips/${noraClipId}/download`).expect(200);

      youtube.set('norafirst01', { views: 1_000, caption: `Watch this ${TAGS}` });
      await post(nora, path, { contentType: 'LINK', ...link('norafirst01') }).expect(400);
      const sent = await post(nora, path, body);
      expect([sent.status, sent.body.message]).toEqual([201, undefined]);
      noraSubmissionId = sent.body.id;
      await post(brand, `/submissions/${noraSubmissionId}/approve`).expect(409);
      await queue.drain();

      expect(await submitted(nora, noraSubmissionId)).toMatchObject({
        status: 'PENDING',
        check: { duplicate: 'PASSED', caption: 'PASSED', flags: [] },
      });
      await post(brand, `/submissions/${noraSubmissionId}/approve`).expect(200);
    });

    it('pays nothing below the minimum, then every view up to the cap per clip', async () => {
      expect(await accrued(nora)).toBe(0);
      expect(await submitted(nora, noraSubmissionId)).toMatchObject({ views: 1_000, viewsToGo: 4_000 });

      youtube.set('norafirst01', { views: 10_000, caption: `Watch this ${TAGS}` });
      await nextDay();
      expect(await accrued(nora)).toBe(2_000);

      youtube.set('norafirst01', { views: 50_000, caption: `Watch this ${TAGS}` });
      await nextDay();
      // $100 by views, but one clip earns at most $40.
      expect(await accrued(nora)).toBe(4_000);
    });

    it('refuses a copy of the clip from another account', async () => {
      const clip = await prisma.clip.findUniqueOrThrow({ where: { id: noraClipId } });
      const location = await app
        .get(ImageStorage)
        .readLocation((clip.exportUrl as string).split('/local-assets/')[1]);
      const copy = await upload(omar, location, 'SUBMISSION');
      const path = `/campaigns/${campaignId}/submissions`;
      const body = { contentType: 'UPLOAD', contentUrl: copy.url };
      await post(omar, path, { ...body, ...link('norafirst01') }).expect(409);

      youtube.set('omarcopy001', { views: 90_000, caption: TAGS });
      const sent = await post(omar, path, { ...body, ...link('omarcopy001') }).expect(201);
      await queue.drain();
      expect(await submitted(omar, sent.body.id)).toMatchObject({
        status: 'PENDING',
        check: { duplicate: 'FAILED' },
        earnedMinor: 0,
      });
      const refused = await post(brand, `/submissions/${sent.body.id}/approve`).expect(409);
      expect(refused.body.message).toContain('copy');
    });

    it('approves on its own once the caption is fixed, and stops at the cap per clipper', async () => {
      await patch(brand, `/campaigns/${campaignId}`, { autoApproveClips: true }).expect(200);
      const cut = await post(nora, `/sources/${sourceId}/clips`, {
        startSeconds: 70,
        endSeconds: 90,
      }).expect(201);
      await post(nora, `/clips/${cut.body.id}/export`).expect(202);
      await queue.drain();

      youtube.set('norasecond1', { views: 40_000, caption: 'No tags here' });
      const sent = await post(nora, `/campaigns/${campaignId}/submissions`, {
        contentType: 'LINK',
        clipId: cut.body.id,
        ...link('norasecond1'),
      }).expect(201);
      await queue.drain();
      expect(await submitted(nora, sent.body.id)).toMatchObject({
        status: 'PENDING',
        check: { duplicate: 'PASSED', caption: 'FAILED', missingTags: ['#ZeyooClips', '@zeyoo.app'] },
      });

      youtube.set('norasecond1', { views: 40_000, caption: TAGS });
      await post(nora, `/submissions/${sent.body.id}/clip-check`).expect(202);
      await queue.drain();
      expect(await submitted(nora, sent.body.id)).toMatchObject({
        status: 'APPROVED',
        automatic: true,
        earnedMinor: 4_000,
      });
      // Two clips at $40 each, but one clipper earns at most $60.
      expect(await accrued(nora)).toBe(6_000);

      const review = await get(brand, `/campaigns/${campaignId}/clips`).expect(200);
      expect(review.body).toHaveLength(3);
      await get(omar, `/campaigns/${campaignId}/clips`).expect(403);
    });

    it('stops counting a clip whose tags are taken off later', async () => {
      youtube.set('norafirst01', { views: 60_000, caption: 'Tags removed' });
      await nextDay();
      expect(await submitted(nora, noraSubmissionId)).toMatchObject({
        check: { caption: 'FAILED', missingTags: ['#ZeyooClips', '@zeyoo.app'] },
        earnedMinor: 0,
      });
      expect(await accrued(nora)).toBe(6_000);
    });

    it('refuses typed-in views', async () => {
      await post(brand, `/submissions/${noraSubmissionId}/views`, { views: 1 }).expect(409);
    });
  });

  describe('looking after the videos', () => {
    it('deletes clips nobody submitted after 30 days and keeps submitted ones', async () => {
      await app.get(ClipService).removeExpired(new Date(Date.now() + 31 * DAY));
      const left = await prisma.clip.findMany({ where: { campaignId } });
      expect(left).toHaveLength(2);
      expect(left.every((clip) => clip.submissionId !== null)).toBe(true);
    });

    it('lets staff block a video, which takes it from clippers', async () => {
      await post(brand, `/admin/sources/${sourceId}/block`, { reason: 'Not theirs' }).expect(403);
      const blocked = await post(staff, `/admin/sources/${sourceId}/block`, { reason: 'Not theirs' });
      expect([blocked.status, blocked.body.status]).toEqual([200, 'BLOCKED']);
      const { body } = await get(nora, `/campaigns/${campaignId}/sources`).expect(200);
      expect(body.map(({ title }: { title: string }) => title)).not.toContain('Episode 1');
      await post(nora, `/sources/${sourceId}/find-clips`).expect(409);
    });

    it('ends the licence when the campaign closes', async () => {
      await post(brand, `/campaigns/${campaignId}/close`).expect(200);
      const download = `/campaigns/${campaignId}/sources/${sourceId}/download`;
      await get(nora, download).expect(409);
    });
  });
});
