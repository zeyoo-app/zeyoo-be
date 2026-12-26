-- CreateEnum
CREATE TYPE "CreatorLevel" AS ENUM ('STARTER', 'RISING', 'PRO', 'ELITE', 'ICON');

-- CreateEnum
CREATE TYPE "XpSource" AS ENUM ('SUBMISSION_APPROVED', 'CLEAN_APPROVAL', 'VERIFIED_VIEWS', 'VOUCHER_REDEEMED', 'IDENTITY_VERIFIED', 'SOCIAL_CONNECTED', 'WEEKLY_STREAK', 'CHALLENGE_PRIZE', 'REVERSAL');

-- CreateEnum
CREATE TYPE "BadgeRule" AS ENUM ('APPROVED_POSTS', 'VERIFIED_VIEWS', 'CLEAN_APPROVALS_IN_A_ROW', 'VOUCHERS_REDEEMED', 'IDENTITY_VERIFIED', 'MANUAL');

-- CreateEnum
CREATE TYPE "ChallengeScope" AS ENUM ('PLATFORM', 'CAMPAIGN');

-- CreateEnum
CREATE TYPE "ChallengeStatus" AS ENUM ('DRAFT', 'LIVE', 'REVIEW', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "LeaderboardPeriod" AS ENUM ('WEEKLY', 'MONTHLY');

-- AlterEnum
ALTER TYPE "LedgerAccountOwnerType" ADD VALUE 'CHALLENGE_POOL';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "LedgerTransactionType" ADD VALUE 'CHALLENGE_POOL_FUNDING';
ALTER TYPE "LedgerTransactionType" ADD VALUE 'CHALLENGE_PRIZE';
ALTER TYPE "LedgerTransactionType" ADD VALUE 'CHALLENGE_POOL_RETURN';

-- AlterTable
ALTER TABLE "campaign_fundings" ADD COLUMN     "prizePoolAmount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "campaign_invitations" ADD COLUMN     "visibleFrom" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "campaigns" ADD COLUMN     "prizePoolAmount" INTEGER;

-- CreateTable
CREATE TABLE "xp_events" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "source" "XpSource" NOT NULL,
    "points" INTEGER NOT NULL,
    "referenceId" TEXT NOT NULL,
    "campaignId" UUID,
    "submissionId" UUID,
    "categoryId" UUID,
    "earnedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "xp_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "creator_standings" (
    "userId" UUID NOT NULL,
    "xp" INTEGER NOT NULL DEFAULT 0,
    "level" "CreatorLevel" NOT NULL DEFAULT 'STARTER',
    "streakWeeks" INTEGER NOT NULL DEFAULT 0,
    "streakWeekStart" TIMESTAMP(3),
    "programInvitedAt" TIMESTAMP(3),
    "programJoinedAt" TIMESTAMP(3),
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "creator_standings_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "badges" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "nameEn" TEXT NOT NULL,
    "nameAr" TEXT NOT NULL,
    "descriptionEn" TEXT NOT NULL,
    "descriptionAr" TEXT NOT NULL,
    "icon" TEXT NOT NULL,
    "rule" "BadgeRule" NOT NULL,
    "threshold" INTEGER NOT NULL DEFAULT 1,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 100,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "badges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "creator_badges" (
    "id" UUID NOT NULL,
    "badgeId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "awardedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "challengeId" UUID,
    "awardedByStaffId" UUID,

    CONSTRAINT "creator_badges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "challenges" (
    "id" UUID NOT NULL,
    "scope" "ChallengeScope" NOT NULL,
    "status" "ChallengeStatus" NOT NULL DEFAULT 'DRAFT',
    "campaignId" UUID,
    "organizationId" UUID,
    "titleEn" TEXT NOT NULL,
    "titleAr" TEXT,
    "descriptionEn" TEXT NOT NULL DEFAULT '',
    "descriptionAr" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "reviewEndsAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "country" TEXT,
    "categoryId" UUID,
    "targetPosts" INTEGER,
    "winnerCount" INTEGER,
    "badgeId" UUID,
    "prizeXp" INTEGER NOT NULL DEFAULT 0,
    "prizePoolAmount" INTEGER NOT NULL DEFAULT 0,
    "currencyCode" TEXT NOT NULL,
    "prizeSplitBps" INTEGER[] DEFAULT ARRAY[5000, 3000, 2000]::INTEGER[],
    "minViews" INTEGER NOT NULL DEFAULT 1000,
    "createdByUserId" UUID NOT NULL,
    "refreshedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "challenges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "challenge_entries" (
    "id" UUID NOT NULL,
    "challengeId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "score" INTEGER NOT NULL DEFAULT 0,
    "approvedPosts" INTEGER NOT NULL DEFAULT 0,
    "reachedAt" TIMESTAMP(3) NOT NULL,
    "rank" INTEGER,
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "prizeAmount" INTEGER NOT NULL DEFAULT 0,
    "prizeXp" INTEGER NOT NULL DEFAULT 0,
    "won" BOOLEAN NOT NULL DEFAULT false,
    "prizePaidAt" TIMESTAMP(3),

    CONSTRAINT "challenge_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "leaderboard_snapshots" (
    "id" UUID NOT NULL,
    "period" "LeaderboardPeriod" NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "board" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "userId" UUID NOT NULL,
    "score" INTEGER NOT NULL,
    "reachedAt" TIMESTAMP(3) NOT NULL,
    "takenAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "leaderboard_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "xp_events_userId_earnedAt_idx" ON "xp_events"("userId", "earnedAt");

-- CreateIndex
CREATE INDEX "xp_events_earnedAt_idx" ON "xp_events"("earnedAt");

-- CreateIndex
CREATE UNIQUE INDEX "xp_events_source_referenceId_key" ON "xp_events"("source", "referenceId");

-- CreateIndex
CREATE INDEX "creator_standings_level_idx" ON "creator_standings"("level");

-- CreateIndex
CREATE UNIQUE INDEX "badges_key_key" ON "badges"("key");

-- CreateIndex
CREATE INDEX "creator_badges_userId_idx" ON "creator_badges"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "creator_badges_badgeId_userId_key" ON "creator_badges"("badgeId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "challenges_campaignId_key" ON "challenges"("campaignId");

-- CreateIndex
CREATE INDEX "challenges_scope_status_idx" ON "challenges"("scope", "status");

-- CreateIndex
CREATE INDEX "challenges_status_endsAt_idx" ON "challenges"("status", "endsAt");

-- CreateIndex
CREATE INDEX "challenge_entries_challengeId_rank_idx" ON "challenge_entries"("challengeId", "rank");

-- CreateIndex
CREATE INDEX "challenge_entries_userId_idx" ON "challenge_entries"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "challenge_entries_challengeId_userId_key" ON "challenge_entries"("challengeId", "userId");

-- CreateIndex
CREATE INDEX "leaderboard_snapshots_period_periodStart_board_rank_idx" ON "leaderboard_snapshots"("period", "periodStart", "board", "rank");

-- CreateIndex
CREATE UNIQUE INDEX "leaderboard_snapshots_period_periodStart_board_userId_key" ON "leaderboard_snapshots"("period", "periodStart", "board", "userId");

-- AddForeignKey
ALTER TABLE "creator_badges" ADD CONSTRAINT "creator_badges_badgeId_fkey" FOREIGN KEY ("badgeId") REFERENCES "badges"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "challenges" ADD CONSTRAINT "challenges_badgeId_fkey" FOREIGN KEY ("badgeId") REFERENCES "badges"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "challenge_entries" ADD CONSTRAINT "challenge_entries_challengeId_fkey" FOREIGN KEY ("challengeId") REFERENCES "challenges"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- The starting badges. Staff can add more in the admin console.
INSERT INTO "badges" ("id","key","nameEn","nameAr","descriptionEn","descriptionAr","icon","rule","threshold","sortOrder","updatedAt") VALUES
  (gen_random_uuid(),'first_post','First approved post','أول منشور معتمد','A brand approved your first post.','اعتمدت علامة تجارية أول منشور لك.','sparkles','APPROVED_POSTS'::"BadgeRule",1,10,CURRENT_TIMESTAMP),
  (gen_random_uuid(),'verified','Verified','موثّق','Zeyoo checked your identity.','تحقّقت زيو من هويتك.','shield','IDENTITY_VERIFIED'::"BadgeRule",1,20,CURRENT_TIMESTAMP),
  (gen_random_uuid(),'ten_campaigns','10 campaigns','10 حملات','Approved posts on 10 campaigns.','منشورات معتمدة في 10 حملات.','trophy','APPROVED_POSTS'::"BadgeRule",10,30,CURRENT_TIMESTAMP),
  (gen_random_uuid(),'views_100k','100K views club','نادي 100 ألف مشاهدة','100,000 verified views on approved posts.','100,000 مشاهدة موثّقة على منشوراتك المعتمدة.','eye','VERIFIED_VIEWS'::"BadgeRule",100000,40,CURRENT_TIMESTAMP),
  (gen_random_uuid(),'views_1m','1M views club','نادي المليون مشاهدة','1,000,000 verified views on approved posts.','1,000,000 مشاهدة موثّقة على منشوراتك المعتمدة.','rocket','VERIFIED_VIEWS'::"BadgeRule",1000000,50,CURRENT_TIMESTAMP),
  (gen_random_uuid(),'clean_record','Clean record','سجل نظيف','10 approvals in a row with no changes asked.','10 موافقات متتالية دون طلب أي تعديل.','check','CLEAN_APPROVALS_IN_A_ROW'::"BadgeRule",10,60,CURRENT_TIMESTAMP),
  (gen_random_uuid(),'local_hero','Local hero','بطل محلي','5 perks redeemed in store.','استخدمت 5 هدايا في المتاجر.','pin','VOUCHERS_REDEEMED'::"BadgeRule",5,70,CURRENT_TIMESTAMP);

-- Prizes from challenges Zeyoo runs belong to no campaign.
ALTER TABLE "earning_holds" ALTER COLUMN "campaignId" DROP NOT NULL;

-- A prize, and what is left of a pool, can be posted to the ledger only once, even if two
-- settlements ever ran at the same time.
CREATE UNIQUE INDEX "ledger_transactions_challenge_once" ON "ledger_transactions"("reference") WHERE "reference" LIKE 'challenge-%';
