-- Perks: Perk campaigns (in-store voucher rewards), the single Zeyoo Perks plan, the
-- company's store location, and once-per-tick background job leases.

-- CreateEnum
CREATE TYPE "CampaignKind" AS ENUM ('CASH', 'PERK');

-- CreateEnum
CREATE TYPE "PerkParticipationStatus" AS ENUM ('HOLDING', 'SUBMITTED', 'NEEDS_CHANGES', 'AWAITING_VIEWS', 'REWARDED', 'RELEASED');

-- CreateEnum
CREATE TYPE "PerkReleaseReason" AS ENUM ('HOLD_EXPIRED', 'RESUBMIT_EXPIRED', 'WITHDRAWN', 'REJECTED', 'VIEWS_NOT_REACHED');

-- CreateEnum
CREATE TYPE "PerkVoucherStatus" AS ENUM ('ACTIVE', 'REDEEMED', 'EXPIRED', 'VOID');

-- AlterEnum
ALTER TYPE "CampaignStatus" ADD VALUE 'PAUSED';

-- AlterTable
ALTER TABLE "billing_plans" DROP COLUMN "allowsPrivateCampaigns",
DROP COLUMN "maxActiveCampaigns",
DROP COLUMN "platformFeeBps",
DROP COLUMN "priceMinorSar";

-- AlterTable
ALTER TABLE "billing_payment_methods" ADD COLUMN     "stripeCustomerId" TEXT,
ADD COLUMN     "stripePaymentMethodId" TEXT;

-- AlterTable
ALTER TABLE "campaigns" ADD COLUMN     "kind" "CampaignKind" NOT NULL DEFAULT 'CASH',
ADD COLUMN     "publishRequestedAt" TIMESTAMP(3),
ALTER COLUMN "budgetAmount" DROP NOT NULL,
ALTER COLUMN "rewardType" DROP NOT NULL,
ALTER COLUMN "rewardAmount" DROP NOT NULL;

-- AlterTable
ALTER TABLE "iam_organizations" ADD COLUMN     "storeAddress" TEXT,
ADD COLUMN     "storeCity" TEXT,
ADD COLUMN     "storeCountryCode" TEXT,
ADD COLUMN     "storeLat" DOUBLE PRECISION,
ADD COLUMN     "storeLng" DOUBLE PRECISION,
ADD COLUMN     "storePlaceId" TEXT,
ADD COLUMN     "storeTimezone" TEXT;

-- AlterTable
ALTER TABLE "notification_preferences" ADD COLUMN     "perkUpdates" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "billing_invoices" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "stripeInvoiceId" TEXT NOT NULL,
    "amountPaid" INTEGER NOT NULL,
    "currencyCode" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_perks" (
    "campaignId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "details" TEXT,
    "quantity" INTEGER NOT NULL,
    "reservedCount" INTEGER NOT NULL DEFAULT 0,
    "minViews" INTEGER,
    "redeemBy" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaign_perks_pkey" PRIMARY KEY ("campaignId")
);

-- CreateTable
CREATE TABLE "perk_participations" (
    "id" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "status" "PerkParticipationStatus" NOT NULL DEFAULT 'HOLDING',
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deadlineAt" TIMESTAMP(3),
    "reminderSentAt" TIMESTAMP(3),
    "submissionId" UUID,
    "releasedAt" TIMESTAMP(3),
    "releaseReason" "PerkReleaseReason",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "perk_participations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "perk_vouchers" (
    "id" UUID NOT NULL,
    "participationId" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "perkTitle" TEXT NOT NULL,
    "status" "PerkVoucherStatus" NOT NULL DEFAULT 'ACTIVE',
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "expiryReminderSentAt" TIMESTAMP(3),
    "redeemedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "perk_vouchers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_scheduled_job_leases" (
    "name" TEXT NOT NULL,
    "lastRunAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_scheduled_job_leases_pkey" PRIMARY KEY ("name")
);

-- CreateIndex
CREATE UNIQUE INDEX "billing_invoices_stripeInvoiceId_key" ON "billing_invoices"("stripeInvoiceId");

-- CreateIndex
CREATE INDEX "billing_invoices_organizationId_idx" ON "billing_invoices"("organizationId");

-- CreateIndex
CREATE INDEX "perk_participations_creatorUserId_idx" ON "perk_participations"("creatorUserId");

-- CreateIndex
CREATE INDEX "perk_participations_status_deadlineAt_idx" ON "perk_participations"("status", "deadlineAt");

-- CreateIndex
CREATE UNIQUE INDEX "perk_participations_campaignId_creatorUserId_key" ON "perk_participations"("campaignId", "creatorUserId");

-- CreateIndex
CREATE UNIQUE INDEX "perk_vouchers_participationId_key" ON "perk_vouchers"("participationId");

-- CreateIndex
CREATE UNIQUE INDEX "perk_vouchers_code_key" ON "perk_vouchers"("code");

-- CreateIndex
CREATE INDEX "perk_vouchers_creatorUserId_status_idx" ON "perk_vouchers"("creatorUserId", "status");

-- CreateIndex
CREATE INDEX "perk_vouchers_organizationId_idx" ON "perk_vouchers"("organizationId");

-- CreateIndex
CREATE INDEX "perk_vouchers_status_expiresAt_idx" ON "perk_vouchers"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "campaigns_kind_status_idx" ON "campaigns"("kind", "status");

-- AddForeignKey
ALTER TABLE "campaign_perks" ADD CONSTRAINT "campaign_perks_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "perk_participations" ADD CONSTRAINT "perk_participations_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "perk_vouchers" ADD CONSTRAINT "perk_vouchers_participationId_fkey" FOREIGN KEY ("participationId") REFERENCES "perk_participations"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A Cash campaign always carries its money terms; a Perk campaign never does, so
-- ledger code cannot run against it.
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_kind_terms_check" CHECK (
  ("kind" = 'CASH' AND "budgetAmount" IS NOT NULL AND "rewardType" IS NOT NULL AND "rewardAmount" IS NOT NULL)
  OR ("kind" = 'PERK' AND "budgetAmount" IS NULL AND "rewardType" IS NULL AND "rewardAmount" IS NULL)
);

-- Spots in use can never exceed the perks on offer or drop below zero.
ALTER TABLE "campaign_perks" ADD CONSTRAINT "campaign_perks_quantity_check" CHECK ("quantity" > 0);
ALTER TABLE "campaign_perks" ADD CONSTRAINT "campaign_perks_reserved_check" CHECK ("reservedCount" >= 0 AND "reservedCount" <= "quantity");

-- The Starter / Growth / Scale tiers are gone: Zeyoo Perks is the only plan. Anyone
-- subscribed to a former tier moves to Perks (their Stripe subscriptions are switched
-- by scripts/migrate-subscriptions-to-perks.ts), and the old plan rows are removed.
UPDATE "billing_subscriptions" SET "planKey" = 'perks' WHERE "planKey" <> 'perks';
DELETE FROM "billing_plans" WHERE "key" <> 'perks';
