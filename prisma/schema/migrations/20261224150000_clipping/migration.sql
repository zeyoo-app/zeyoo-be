-- CreateEnum
CREATE TYPE "ClipCheckResult" AS ENUM ('PENDING', 'PASSED', 'FAILED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "ClipProjectStage" AS ENUM ('QUEUED', 'TRANSCRIBING', 'PICKING', 'RENDERING', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "ClipOrigin" AS ENUM ('MANUAL', 'AI');

-- CreateEnum
CREATE TYPE "ClipCaptionStyle" AS ENUM ('NONE', 'CLASSIC', 'BOLD', 'HIGHLIGHT');

-- CreateEnum
CREATE TYPE "MediaJobKind" AS ENUM ('PROBE_ASSET', 'IMPORT_SOURCE', 'FIND_CLIPS', 'RENDER_PREVIEW', 'EXPORT_CLIP', 'CHECK_CLIP');

-- CreateEnum
CREATE TYPE "MediaJobStatus" AS ENUM ('QUEUED', 'RUNNING', 'DONE', 'FAILED');

-- DropIndex
DROP INDEX "submissions_campaignId_creatorUserId_key";

-- AlterTable
ALTER TABLE "campaigns" ADD COLUMN     "autoApproveClips" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "maxRewardPerClipAmount" INTEGER,
ADD COLUMN     "minViewsPerClip" INTEGER,
ADD COLUMN     "postingClosesAt" TIMESTAMP(3),
ADD COLUMN     "postingOpensAt" TIMESTAMP(3),
ADD COLUMN     "requiredCaption" TEXT;

-- AlterTable
ALTER TABLE "media_assets" ADD COLUMN     "blockedAt" TIMESTAMP(3),
ADD COLUMN     "blockedReason" TEXT,
ADD COLUMN     "durationSeconds" DOUBLE PRECISION,
ADD COLUMN     "fingerprint" TEXT,
ADD COLUMN     "height" INTEGER,
ADD COLUMN     "width" INTEGER;

-- AlterTable
ALTER TABLE "media_clips" ADD COLUMN     "campaignId" UUID,
ADD COLUMN     "captionStyle" "ClipCaptionStyle" NOT NULL DEFAULT 'CLASSIC',
ADD COLUMN     "captionWords" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "creatorUserId" UUID,
ADD COLUMN     "expiresAt" TIMESTAMP(3),
ADD COLUMN     "exportStatus" "MediaStatus",
ADD COLUMN     "exportUrl" TEXT,
ADD COLUMN     "failureReason" TEXT,
ADD COLUMN     "fingerprint" TEXT,
ADD COLUMN     "origin" "ClipOrigin" NOT NULL DEFAULT 'MANUAL',
ADD COLUMN     "postCaption" TEXT,
ADD COLUMN     "projectId" UUID,
ADD COLUMN     "reason" TEXT,
ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "sourceId" UUID,
ADD COLUMN     "submissionId" UUID,
ADD COLUMN     "title" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "startSeconds" SET DATA TYPE DOUBLE PRECISION,
ALTER COLUMN "endSeconds" SET DATA TYPE DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "platform_settings" ADD COLUMN     "clipMonthlyMinutes" INTEGER NOT NULL DEFAULT 600,
ADD COLUMN     "clipWatermark" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "social_tracked_posts" ADD COLUMN     "caption" TEXT;

-- AlterTable
ALTER TABLE "submission_reviews" ADD COLUMN     "automatic" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "submissions" ADD COLUMN     "slot" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "clipping_sources" (
    "id" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "assetId" UUID,
    "externalUrl" TEXT,
    "title" TEXT NOT NULL,
    "notes" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "removedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "clipping_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clipping_licences" (
    "campaignId" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "agreedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "clipping_licences_pkey" PRIMARY KEY ("campaignId","creatorUserId")
);

-- CreateTable
CREATE TABLE "clipping_checks" (
    "submissionId" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "clipId" UUID,
    "assetId" UUID,
    "fingerprint" TEXT,
    "duplicate" "ClipCheckResult" NOT NULL DEFAULT 'PENDING',
    "duplicateOfId" UUID,
    "caption" "ClipCheckResult" NOT NULL DEFAULT 'PENDING',
    "missingTags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "flags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "checkedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "clipping_checks_pkey" PRIMARY KEY ("submissionId")
);

-- CreateTable
CREATE TABLE "clipping_projects" (
    "id" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "sourceId" UUID NOT NULL,
    "assetId" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "language" TEXT NOT NULL,
    "stage" "ClipProjectStage" NOT NULL DEFAULT 'QUEUED',
    "sourceMinutes" INTEGER NOT NULL,
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "clipping_projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_transcripts" (
    "assetId" UUID NOT NULL,
    "language" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "words" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_transcripts_pkey" PRIMARY KEY ("assetId")
);

-- CreateTable
CREATE TABLE "media_jobs" (
    "id" UUID NOT NULL,
    "kind" "MediaJobKind" NOT NULL,
    "subjectId" UUID NOT NULL,
    "status" "MediaJobStatus" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "runAfter" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "media_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "clipping_sources_campaignId_idx" ON "clipping_sources"("campaignId");

-- CreateIndex
CREATE INDEX "clipping_checks_campaignId_idx" ON "clipping_checks"("campaignId");

-- CreateIndex
CREATE INDEX "clipping_projects_creatorUserId_createdAt_idx" ON "clipping_projects"("creatorUserId", "createdAt");

-- CreateIndex
CREATE INDEX "clipping_projects_campaignId_idx" ON "clipping_projects"("campaignId");

-- CreateIndex
CREATE INDEX "media_jobs_status_runAfter_idx" ON "media_jobs"("status", "runAfter");

-- CreateIndex
CREATE INDEX "media_jobs_kind_subjectId_idx" ON "media_jobs"("kind", "subjectId");

-- CreateIndex
CREATE INDEX "media_clips_creatorUserId_campaignId_idx" ON "media_clips"("creatorUserId", "campaignId");

-- CreateIndex
CREATE INDEX "media_clips_expiresAt_idx" ON "media_clips"("expiresAt");

-- CreateIndex
CREATE INDEX "media_clips_submissionId_idx" ON "media_clips"("submissionId");

-- CreateIndex
CREATE UNIQUE INDEX "submissions_campaignId_creatorUserId_slot_key" ON "submissions"("campaignId", "creatorUserId", "slot");

-- AddForeignKey
ALTER TABLE "clipping_sources" ADD CONSTRAINT "clipping_sources_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clipping_sources" ADD CONSTRAINT "clipping_sources_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "media_assets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_transcripts" ADD CONSTRAINT "media_transcripts_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "media_assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_clips" ADD CONSTRAINT "media_clips_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "clipping_projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

