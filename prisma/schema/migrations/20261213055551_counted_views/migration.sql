-- Counted views (spec §7): signals and counted views per reading, the reason for every
-- excluded view, the read cadence and freeze per post, and the view-risk score.

-- CreateEnum
CREATE TYPE "ViewExclusionReason" AS ENUM ('PAID_VIEWS', 'REPEAT_VIEWERS');

-- AlterTable
ALTER TABLE "creator_risk_states" ADD COLUMN     "score" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "signals" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "fraud_cases" ALTER COLUMN "createdByUserId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "social_metric_snapshots" ADD COLUMN     "avgWatchSeconds" DOUBLE PRECISION,
ADD COLUMN     "countedViews" INTEGER,
ADD COLUMN     "paidViews" INTEGER,
ADD COLUMN     "reach" INTEGER,
ADD COLUMN     "viewsByCountry" JSONB;

-- CreateTable
CREATE TABLE "social_metric_view_exclusions" (
    "id" UUID NOT NULL,
    "snapshotId" UUID NOT NULL,
    "reason" "ViewExclusionReason" NOT NULL,
    "views" INTEGER NOT NULL,

    CONSTRAINT "social_metric_view_exclusions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "social_tracked_posts" (
    "submissionId" UUID NOT NULL,
    "platform" "SocialPlatform" NOT NULL,
    "campaignId" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "postedAt" TIMESTAMP(3) NOT NULL,
    "lastReadAt" TIMESTAMP(3),
    "nextReadAt" TIMESTAMP(3) NOT NULL,
    "frozenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "social_tracked_posts_pkey" PRIMARY KEY ("submissionId","platform")
);

-- CreateIndex
CREATE INDEX "social_metric_view_exclusions_snapshotId_idx" ON "social_metric_view_exclusions"("snapshotId");

-- CreateIndex
CREATE INDEX "social_tracked_posts_campaignId_idx" ON "social_tracked_posts"("campaignId");

-- CreateIndex
CREATE INDEX "social_tracked_posts_creatorUserId_idx" ON "social_tracked_posts"("creatorUserId");

-- AddForeignKey
ALTER TABLE "social_metric_view_exclusions" ADD CONSTRAINT "social_metric_view_exclusions_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "social_metric_snapshots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
