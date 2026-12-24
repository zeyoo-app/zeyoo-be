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
process.env.R2_BUCKET = 'e2e-bucket';
process.env.PUBLIC_ASSET_BASE_URL = 'https://cdn.e2e.test';

import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { RiskLevel } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { ZodValidationPipe } from 'nestjs-zod';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { OutreachService } from '../../src/modules/campaigns/campaigns.public';
import { ChallengeService } from '../../src/modules/gamification/services/challenge.service';
import { GamificationScheduler } from '../../src/modules/gamification/services/gamification.scheduler';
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

const HOUR = 60 * 60 * 1000;
const inHours = (hours: number): Date => new Date(Date.now() + hours * HOUR);

interface Creator {
  name: string;
  email: string;
  token: string;
  userId: string;
}

/**
 * XP, levels, badges, leaderboards and challenges against a real database: only approved
 * work with views read from the platform scores, fraud takes it back, a brand's prize pool
 * is paid in with the budget, held apart, paid to winners after the review, and returned
 * when nobody qualifies.
 */
describe('Gamification (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let http: () => request.SuperTest<request.Test>;
  let challenges: ChallengeService;
  let hourly: GamificationScheduler;
  let organizationId: string;
  let categoryId: string;
  let staffToken: string;

  const runId = Date.now();
  const brand = { email: `game-brand-${runId}@test.dev`, token: '', userId: '' };
  const creators = ['amal', 'badr', 'dana', 'faisal'].map((name): Creator => ({
    name,
    email: `game-${name}-${runId}@test.dev`,
    token: '',
    userId: '',
  }));
  const [amal, badr, dana, faisal] = creators;
  const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

  const signIn = async (email: string, userType: 'BRAND_USER' | 'CREATOR'): Promise<string> => {
    await http().post('/v1/auth/email/code').send({ email }).expect(200);
    const verified = await http()
      .post('/v1/auth/email/code/verify')
      .send({ email, code: sentCodes.get(email), userType })
      .expect(200);
    return verified.body.accessToken as string;
  };

  const createCampaign = async (extra: object = {}): Promise<string> => {
    const created = await http()
      .post(`/v1/organizations/${organizationId}/campaigns`)
      .set(auth(brand.token))
      .send({
        title: 'Winter menu',
        description: 'Show the new winter menu.',
        platforms: ['TIKTOK'],
        endDate: '2027-06-30',
        currencyCode: 'USD',
        budgetAmount: 100_000,
        rewardType: 'FIXED_PER_ITEM',
        rewardAmount: 5_000,
        categoryId,
        ...extra,
      });
    expect([created.status, created.body]).toEqual([201, expect.anything()]);
    return created.body.id as string;
  };

  const fundAndPublish = async (campaignId: string): Promise<void> => {
    await http()
      .post(`/v1/campaigns/${campaignId}/funding`)
      .set(auth(brand.token))
      .send({ amountMinor: 100_000 })
      .expect(201);
    await http().post(`/v1/campaigns/${campaignId}/publish`).set(auth(brand.token)).expect(200);
  };

  /** A pending submission, which the brand then approves through the API. */
  const approvedPost = async (campaignId: string, creator: Creator): Promise<string> => {
    const submission = await prisma.submission.create({
      data: {
        campaignId,
        creatorUserId: creator.userId,
        revisions: { create: { contentType: 'LINK', contentUrl: 'https://tiktok.com/@a/video/1' } },
      },
    });
    const reviewed = await http()
      .post(`/v1/submissions/${submission.id}/review`)
      .set(auth(brand.token))
      .send({ decision: 'APPROVED' });
    expect([reviewed.status, reviewed.body.status]).toEqual([expect.any(Number), 'APPROVED']);
    return submission.id;
  };

  const readViews = (
    campaignId: string,
    creator: Creator,
    submissionId: string,
    views: number,
    source: 'PLATFORM_API' | 'MANUAL' = 'PLATFORM_API',
    capturedAt = new Date(),
  ): Promise<unknown> =>
    prisma.metricSnapshot.create({
      data: {
        campaignId,
        creatorUserId: creator.userId,
        submissionId,
        platform: 'TIKTOK',
        source,
        views,
        countedViews: views,
        likes: 0,
        comments: 0,
        shares: 0,
        capturedAt,
      },
    });

  const fraudCase = (
    campaignId: string,
    creator: Creator,
    level: RiskLevel,
    status: 'OPEN' | 'RESOLVED' = 'OPEN',
  ): Promise<{ id: string }> =>
    prisma.fraudCase.create({
      data: { campaignId, creatorUserId: creator.userId, level, status },
    });

  const progress = async (creator: Creator): Promise<request.Response['body']> =>
    (await http().get('/v1/me/progress').set(auth(creator.token)).expect(200)).body;

  const wallet = async (creator: Creator): Promise<number> =>
    (await http().get('/v1/me/wallet').set(auth(creator.token)).expect(200)).body.lifetimeEarned
      .minorUnits;

  const poolLeft = async (ownerId: string): Promise<number> => {
    const entries = await prisma.ledgerEntry.findMany({
      where: { account: { ownerType: 'CHALLENGE_POOL', ownerId } },
    });
    return entries.reduce(
      (sum, entry) => sum + (entry.direction === 'CREDIT' ? entry.amount : -entry.amount),
      0,
    );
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
    challenges = app.get(ChallengeService);
    hourly = app.get(GamificationScheduler);
    http = () => request(app.getHttpServer()) as unknown as request.SuperTest<request.Test>;

    brand.token = await signIn(brand.email, 'BRAND_USER');
    brand.userId = (await http().get('/v1/me').set(auth(brand.token))).body.id;
    for (const creator of creators) {
      creator.token = await signIn(creator.email, 'CREATOR');
      creator.userId = (await http().get('/v1/me').set(auth(creator.token))).body.id;
      await http()
        .post('/v1/creator-profile')
        .set(auth(creator.token))
        .send({
          displayName: creator.name,
          username: `${creator.name}_${runId}`,
          country: creator === faisal ? 'AE' : 'SA',
        })
        .expect(201);
    }
    organizationId = (
      await http()
        .post('/v1/organizations')
        .set(auth(brand.token))
        .send({ name: `Winter Coffee ${runId}` })
        .expect(201)
    ).body.id;
    categoryId = (
      await prisma.category.create({
        data: { name: `Cafes ${runId}`, slug: `cafes-${runId}` },
      })
    ).id;
    const staffEmail = `game-staff-${runId}@test.dev`;
    await prisma.staffAccount.create({ data: { email: staffEmail, role: 'SUPER_ADMIN' } });
    await http().post('/v1/admin/auth/code').send({ email: staffEmail }).expect(200);
    staffToken = (
      await http()
        .post('/v1/admin/auth/code/verify')
        .send({ email: staffEmail, code: sentCodes.get(staffEmail) })
        .expect(200)
    ).body.accessToken;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('XP, levels and badges', () => {
    let campaignId: string;
    let submissionId: string;

    it('scores an approval as it happens, with the first-post badge', async () => {
      campaignId = await createCampaign();
      await fundAndPublish(campaignId);
      submissionId = await approvedPost(campaignId, amal);

      const standing = await prisma.creatorStanding.findUniqueOrThrow({
        where: { userId: amal.userId },
      });
      // Approved (100), with no changes asked (25), first week of a streak (50).
      expect(standing).toMatchObject({ xp: 175, level: 'STARTER', streakWeeks: 1 });
      const mine = await progress(amal);
      expect(mine.nextLevel).toEqual({ level: 'RISING', xp: 1_000, xpToGo: 825 });
      const earned = mine.badges.filter((badge: { awardedAt: string | null }) => badge.awardedAt);
      expect(earned.map((badge: { key: string }) => badge.key)).toEqual(['first_post']);
      const told = await prisma.notification.count({
        where: { userId: amal.userId, type: 'BADGE_EARNED' },
      });
      expect(told).toBe(1);
    });

    it('counts platform-read views only, and never the same thousand twice', async () => {
      await readViews(campaignId, amal, submissionId, 900_000, 'MANUAL');
      expect((await progress(amal)).xp).toBe(175);
      await readViews(campaignId, amal, submissionId, 12_400);
      expect((await progress(amal)).xp).toBe(175 + 120);
      expect((await progress(amal)).xp).toBe(175 + 120);
      await readViews(campaignId, amal, submissionId, 110_000);
      const mine = await progress(amal);
      expect(mine.xp).toBe(175 + 500);
      const club = mine.badges.find((badge: { key: string }) => badge.key === 'views_100k');
      expect(club.awardedAt).not.toBeNull();
    });

    it('scores a verified identity and a proven social account once', async () => {
      const profile = await prisma.creatorProfile.update({
        where: { userId: amal.userId },
        data: { verificationStatus: 'VERIFIED', verificationReviewedAt: new Date() },
      });
      await prisma.socialAccount.createMany({
        data: [
          { creatorProfileId: profile.id, platform: 'TIKTOK', handle: 'a', verifiedAt: new Date() },
          // A typed-in handle proves nothing.
          { creatorProfileId: profile.id, platform: 'X', handle: 'a' },
        ],
      });
      expect((await progress(amal)).xp).toBe(675 + 200 + 50);
      await prisma.socialAccount.updateMany({
        where: { creatorProfileId: profile.id, platform: 'TIKTOK' },
        data: { status: 'DISCONNECTED' },
      });
      expect((await progress(amal)).xp).toBe(925);
    });

    it('takes back everything a post earned once fraud is confirmed', async () => {
      await fraudCase(campaignId, amal, 'HIGH', 'RESOLVED');
      const mine = await progress(amal);
      // Only the identity and the social account are left.
      expect(mine.xp).toBe(250);
      expect(mine.streakWeeks).toBe(0);
      const earned = mine.badges.filter((badge: { awardedAt: string | null }) => badge.awardedAt);
      expect(earned.map((badge: { key: string }) => badge.key)).toEqual(['verified']);
      expect((await progress(amal)).xp).toBe(250);
    });

    it('shows brands the level and badges, and puts Pro creators first when all else ties', async () => {
      const seen = await http()
        .get(`/v1/creators/${amal.userId}/achievements`)
        .set(auth(brand.token))
        .expect(200);
      expect(seen.body).toMatchObject({ level: 'STARTER', badges: [{ key: 'verified' }] });

      await prisma.creatorStanding.create({
        data: { userId: faisal.userId, xp: 5_000, level: 'PRO' },
      });
      const list = await http().get('/v1/creators').set(auth(brand.token)).expect(200);
      const order = list.body
        .map((creator: { userId: string }) => creator.userId)
        .filter((id: string) => creators.some((creator) => creator.userId === id));
      // Amal is verified; then Faisal by level; then the rest by name.
      expect(order).toEqual([amal, faisal, badr, dana].map((creator) => creator.userId));
      await prisma.creatorStanding.delete({ where: { userId: faisal.userId } });
    });
  });

  describe('leaderboards', () => {
    it('ranks the week by country and category, and hides an open HIGH fraud case', async () => {
      const campaignId = await createCampaign();
      await fundAndPublish(campaignId);
      const post = await approvedPost(campaignId, badr);
      await approvedPost(campaignId, dana);
      await approvedPost(campaignId, faisal);
      await readViews(campaignId, badr, post, 5_000);
      await hourly.runOnce();

      const board = async (query: string, viewer = dana): Promise<request.Response['body']> =>
        (await http().get(`/v1/leaderboards?${query}`).set(auth(viewer.token)).expect(200)).body;
      const local = await board(`period=WEEKLY&country=SA&categoryId=${categoryId}`);
      expect(local.rows.map((row: { userId: string }) => row.userId)).toEqual([
        badr.userId,
        dana.userId,
      ]);
      // The streak bonus belongs to no category, so it is not on a category board.
      expect(local.rows[0]).toMatchObject({ rank: 1, score: 175, displayName: 'badr' });
      expect(local.you).toEqual({ rank: 2, score: 125 });
      const everyone = await board(`period=MONTHLY&categoryId=${categoryId}`, faisal);
      expect(everyone.totalCreators).toBe(3);

      const open = await fraudCase(campaignId, badr, 'HIGH');
      await hourly.runOnce();
      const without = await board(`period=WEEKLY&country=SA&categoryId=${categoryId}`, badr);
      expect(without.rows.map((row: { userId: string }) => row.userId)).toEqual([dana.userId]);
      expect(without.you).toBeNull();
      await prisma.fraudCase.update({ where: { id: open.id }, data: { status: 'DISMISSED' } });
    });
  });

  describe('a brand challenge', () => {
    let campaignId: string;
    let challengeId: string;

    it('adds a prize pool to the bill, with the 5% fee on it', async () => {
      campaignId = await createCampaign();
      const put = await http()
        .put(`/v1/campaigns/${campaignId}/challenge`)
        .set(auth(brand.token))
        .send({ title: 'Top 3 by views', prizePoolAmount: 60_000 })
        .expect(200);
      expect(put.body.challenge).toMatchObject({
        status: 'DRAFT',
        prizesMinor: [30_000, 18_000, 12_000],
        minViews: 1_000,
      });
      challengeId = put.body.challenge.id;
      const quote = await http()
        .get(`/v1/campaigns/${campaignId}/funding/quote`)
        .set(auth(brand.token))
        .expect(200);
      expect(quote.body).toMatchObject({
        budgetMinor: 100_000,
        prizePoolMinor: 60_000,
        feeMinor: 8_000,
        totalMinor: 168_000,
      });
      // A creator cannot set one up, and shares must add up.
      await http()
        .put(`/v1/campaigns/${campaignId}/challenge`)
        .set(auth(amal.token))
        .send({ title: 'Mine now', prizePoolAmount: 60_000 })
        .expect(403);
      await http()
        .put(`/v1/campaigns/${campaignId}/challenge`)
        .set(auth(brand.token))
        .send({ title: 'Bad split', prizePoolAmount: 60_000, prizeSplitBps: [5000, 3000] })
        .expect(400);
    });

    it('holds the pool apart from the budget and fixes the challenge once paid', async () => {
      await fundAndPublish(campaignId);
      expect(await poolLeft(campaignId)).toBe(60_000);
      await http()
        .put(`/v1/campaigns/${campaignId}/challenge`)
        .set(auth(brand.token))
        .send({ title: 'Changed my mind', prizePoolAmount: 100 })
        .expect(409);
      await http()
        .delete(`/v1/campaigns/${campaignId}/challenge`)
        .set(auth(brand.token))
        .expect(409);
      const live = await http()
        .get(`/v1/campaigns/${campaignId}/challenge`)
        .set(auth(badr.token))
        .expect(200);
      expect(live.body.challenge.status).toBe('LIVE');
    });

    it('ranks verified views, needs the minimum, and breaks ties by who was first', async () => {
      const posts = new Map<Creator, string>();
      for (const creator of creators) {
        posts.set(creator, await approvedPost(campaignId, creator));
      }
      const minutesAgo = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);
      await readViews(campaignId, badr, posts.get(badr)!, 8_000, 'PLATFORM_API', minutesAgo(5));
      await readViews(campaignId, dana, posts.get(dana)!, 8_000, 'PLATFORM_API', minutesAgo(9));
      await readViews(campaignId, faisal, posts.get(faisal)!, 999);
      await readViews(campaignId, amal, posts.get(amal)!, 50_000, 'MANUAL');
      await challenges.advance();
      const board = await http()
        .get(`/v1/campaigns/${campaignId}/challenge`)
        .set(auth(faisal.token))
        .expect(200);
      expect(board.body.challenge.rows.map((row: { userId: string }) => row.userId)).toEqual([
        dana.userId,
        badr.userId,
      ]);
      expect(board.body.challenge.you).toMatchObject({ rank: null, score: 999, hidden: false });
    });

    it('freezes for 72 hours, waits for an open fraud case, then pays and returns the rest', async () => {
      const before = { badr: await wallet(badr), dana: await wallet(dana) };
      await prisma.challenge.update({
        where: { id: challengeId },
        data: { endsAt: new Date(Date.now() - 1_000) },
      });
      await challenges.advance();
      const frozen = await prisma.challenge.findUniqueOrThrow({ where: { id: challengeId } });
      expect(frozen.status).toBe('REVIEW');
      expect(frozen.reviewEndsAt!.getTime() - Date.now()).toBeGreaterThan(71 * HOUR);
      expect(await wallet(dana)).toBe(before.dana);

      // Views after the end change nothing.
      const late = await prisma.submission.findFirstOrThrow({
        where: { campaignId, creatorUserId: badr.userId },
      });
      await readViews(campaignId, badr, late.id, 500_000);
      const open = await fraudCase(campaignId, dana, 'HIGH');
      await challenges.advance(inHours(73));
      expect(
        await prisma.challenge.findUniqueOrThrow({ where: { id: challengeId } }),
      ).toMatchObject({ status: 'REVIEW' });
      expect(await wallet(badr)).toBe(before.badr);

      await prisma.fraudCase.update({ where: { id: open.id }, data: { status: 'DISMISSED' } });
      await Promise.all([challenges.advance(inHours(74)), challenges.advance(inHours(74))]);
      await challenges.advance(inHours(75));
      expect(await wallet(dana)).toBe(before.dana + 30_000);
      expect(await wallet(badr)).toBe(before.badr + 18_000);
      expect(await poolLeft(campaignId)).toBe(0);

      const activity = await http()
        .get(`/v1/organizations/${organizationId}/ledger`)
        .set(auth(brand.token))
        .expect(200);
      const lines = activity.body.map(
        (line: { code: string; amount: { minorUnits: number } }) =>
          `${line.code} ${line.amount.minorUnits}`,
      );
      expect(lines).toEqual(
        expect.arrayContaining([
          'prize_pool_card 60000',
          'challenge_prize -30000',
          'challenge_prize -18000',
          'prize_pool_return 12000',
        ]),
      );
      const mine = await http().get('/v1/me/ledger').set(auth(dana.token)).expect(200);
      expect(mine.body.map((line: { code: string }) => line.code)).toContain('challenge_prize');
      const returned = await prisma.ledgerEntry.findFirstOrThrow({
        where: {
          transaction: { type: 'CHALLENGE_POOL_RETURN' },
          account: { ownerType: 'ORGANIZATION_WALLET', ownerId: organizationId },
        },
      });
      expect(returned.amount).toBe(12_000);
    });

    it('returns the whole pool when nobody qualifies', async () => {
      const quiet = await createCampaign();
      await http()
        .put(`/v1/campaigns/${quiet}/challenge`)
        .set(auth(brand.token))
        .send({ title: 'Nobody came', prizePoolAmount: 10_000 })
        .expect(200);
      await fundAndPublish(quiet);
      // Closing the campaign ends its challenge.
      await http().post(`/v1/campaigns/${quiet}/close`).set(auth(brand.token)).expect(200);
      expect(await poolLeft(quiet)).toBe(10_000);
      await challenges.advance(inHours(73));
      expect(await poolLeft(quiet)).toBe(0);
    });
  });

  describe('a Zeyoo challenge', () => {
    it('gives everyone who reaches the goal the badge and XP', async () => {
      const badge = await http()
        .post('/v1/admin/gamification/badges')
        .set(auth(staffToken))
        .send({
          nameEn: 'December star',
          nameAr: 'نجم ديسمبر',
          descriptionEn: 'Two approved posts in December.',
          descriptionAr: 'منشوران معتمدان في ديسمبر.',
          icon: 'star',
          rule: 'MANUAL',
        })
        .expect(201);
      const created = await http()
        .post('/v1/admin/gamification/challenges')
        .set(auth(staffToken))
        .send({
          titleEn: '2 approved posts',
          titleAr: 'منشوران معتمدان',
          startsAt: inHours(-24),
          endsAt: inHours(1),
          country: 'SA',
          targetPosts: 2,
          badgeId: badge.body.id,
          prizeXp: 300,
          categoryId,
        });
      expect([created.status, created.body]).toEqual([201, expect.anything()]);
      await challenges.advance();
      const seen = await http().get('/v1/challenges').set(auth(badr.token)).expect(200);
      expect(seen.body.find((c: { id: string }) => c.id === created.body.id).you).toMatchObject({
        approvedPosts: 2,
      });
      // Faisal is in the UAE: not their challenge.
      const abroad = await http().get('/v1/challenges').set(auth(faisal.token)).expect(200);
      expect(abroad.body.map((c: { id: string }) => c.id)).not.toContain(created.body.id);

      const xp = (await progress(badr)).xp;
      await challenges.advance(inHours(2));
      await challenges.advance(inHours(75));
      const after = await progress(badr);
      expect(after.xp).toBe(xp + 300);
      expect(after.badges.map((b: { id: string }) => b.id)).toContain(badge.body.id);
      expect((await progress(amal)).badges.map((b: { id: string }) => b.id)).not.toContain(
        badge.body.id,
      );
    });

    it('lets support staff run challenges but not spend cash', async () => {
      const email = `game-support-${runId}@test.dev`;
      await prisma.staffAccount.create({ data: { email, role: 'SUPPORT' } });
      await http().post('/v1/admin/auth/code').send({ email }).expect(200);
      const support = (
        await http()
          .post('/v1/admin/auth/code/verify')
          .send({ email, code: sentCodes.get(email) })
          .expect(200)
      ).body.accessToken;
      const body = {
        titleEn: 'Cash week',
        titleAr: 'أسبوع الجوائز',
        startsAt: inHours(-1),
        endsAt: inHours(5),
        prizePoolAmount: 5_000,
      };
      await http()
        .post('/v1/admin/gamification/challenges')
        .set(auth(support))
        .send(body)
        .expect(403);
      const cash = await http()
        .post('/v1/admin/gamification/challenges')
        .set(auth(staffToken))
        .send(body)
        .expect(201);
      expect(await poolLeft(cash.body.id)).toBe(5_000);
      await http()
        .post(`/v1/admin/gamification/challenges/${cash.body.id}/cancel`)
        .set(auth(support))
        .expect(204);
      expect(await poolLeft(cash.body.id)).toBe(0);
    });
  });

  describe('level perks', () => {
    it('shows a new private campaign to Elite creators 24 hours before others', async () => {
      await prisma.creatorStanding.update({
        where: { userId: dana.userId },
        data: { level: 'ELITE' },
      });
      const campaignId = await createCampaign({ visibility: 'PRIVATE', title: `Private ${runId}` });
      for (const creator of [dana, badr]) {
        await http()
          .post(`/v1/campaigns/${campaignId}/invitations`)
          .set(auth(brand.token))
          .send({ creatorUserId: creator.userId })
          .expect(201);
      }
      await fundAndPublish(campaignId);
      const sees = async (creator: Creator): Promise<boolean> =>
        (await http().get('/v1/campaigns/discover').set(auth(creator.token)).expect(200)).body.some(
          (campaign: { id: string }) => campaign.id === campaignId,
        );
      const told = (creator: Creator): Promise<number> =>
        prisma.notification.count({
          where: { userId: creator.userId, type: 'OUTREACH_INVITATION' },
        });
      expect([await sees(dana), await sees(badr)]).toEqual([true, false]);
      expect([await told(dana), await told(badr)]).toEqual([1, 0]);
      await http().get(`/v1/campaigns/${campaignId}`).set(auth(badr.token)).expect(403);

      const invitations = app.get(OutreachService);
      expect(await invitations.releaseHeadStarts(inHours(23))).toBe(0);
      expect(await invitations.releaseHeadStarts(inHours(25))).toBe(1);
      expect([await sees(badr), await told(badr)]).toEqual([true, 1]);
    });

    it('invites Icon creators to the programme and features them', async () => {
      await http()
        .put('/v1/me/progress/program')
        .set(auth(badr.token))
        .send({ join: true })
        .expect(409);
      await prisma.xpEvent.create({
        data: {
          userId: badr.userId,
          source: 'CHALLENGE_PRIZE',
          referenceId: randomUUID(),
          points: 50_000,
          earnedAt: new Date(),
        },
      });
      expect(await progress(badr)).toMatchObject({ level: 'ICON', nextLevel: null });
      const joined = await http()
        .put('/v1/me/progress/program')
        .set(auth(badr.token))
        .send({ join: true })
        .expect(200);
      expect(joined.body.program.joinedAt).not.toBeNull();
      const list = await http().get('/v1/creators').set(auth(brand.token)).expect(200);
      expect(
        list.body.find((creator: { userId: string }) => creator.userId === badr.userId),
      ).toMatchObject({ level: 'ICON', featured: true });
    });
  });

  it('gives Arabic readers their news in Arabic', async () => {
    await prisma.outreachPreference.create({ data: { userId: faisal.userId, locale: 'ar' } });
    await prisma.creatorProfile.update({
      where: { userId: faisal.userId },
      data: { verificationStatus: 'VERIFIED', verificationReviewedAt: new Date() },
    });
    await progress(faisal);
    const news = await prisma.notification.findFirstOrThrow({
      where: { userId: faisal.userId, type: 'BADGE_EARNED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(news.title).toBe('شارة جديدة: موثّق');
  });
});
