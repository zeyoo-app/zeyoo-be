-- CreateEnum
CREATE TYPE "OutreachMessageKind" AS ENUM ('INVITATION', 'FOLLOW_UP', 'COUNTER_OFFER', 'BRAND_COUNTER', 'OFFER_ACCEPTED', 'OFFER_DECLINED', 'OFFER_EXPIRED', 'EMAIL_INVITE');

-- CreateEnum
CREATE TYPE "OfferParty" AS ENUM ('BRAND', 'CREATOR');

-- CreateEnum
CREATE TYPE "OfferStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'COUNTERED', 'EXPIRED');

-- AlterEnum
ALTER TYPE "InvitationStatus" ADD VALUE 'EXPIRED';

-- CreateTable
CREATE TABLE "outreach_messages" (
    "id" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "invitationId" UUID,
    "organizationId" UUID NOT NULL,
    "creatorUserId" UUID,
    "recipientEmail" TEXT,
    "senderUserId" UUID,
    "senderParty" "OfferParty",
    "kind" "OutreachMessageKind" NOT NULL,
    "template" TEXT NOT NULL,
    "fields" JSONB NOT NULL DEFAULT '{}',
    "brandNote" TEXT,
    "bodyEn" TEXT NOT NULL,
    "bodyAr" TEXT NOT NULL,
    "offerId" UUID,
    "pushSent" BOOLEAN NOT NULL DEFAULT false,
    "pushHeldReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outreach_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_offers" (
    "id" UUID NOT NULL,
    "invitationId" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "round" INTEGER NOT NULL,
    "proposedBy" "OfferParty" NOT NULL,
    "proposedByUserId" UUID NOT NULL,
    "rewardAmount" INTEGER,
    "postCount" INTEGER NOT NULL DEFAULT 1,
    "currencyCode" TEXT NOT NULL,
    "status" "OfferStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "respondedAt" TIMESTAMP(3),
    "respondedByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_creator_terms" (
    "id" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "offerId" UUID NOT NULL,
    "rewardAmount" INTEGER,
    "postCount" INTEGER NOT NULL,
    "currencyCode" TEXT NOT NULL,
    "agreedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_creator_terms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outreach_preferences" (
    "userId" UUID NOT NULL,
    "receiveBrandOffers" BOOLEAN NOT NULL DEFAULT true,
    "timeZone" TEXT,
    "locale" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outreach_preferences_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "creator_brand_mutes" (
    "id" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "creator_brand_mutes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "outreach_messages_organizationId_kind_createdAt_idx" ON "outreach_messages"("organizationId", "kind", "createdAt");

-- CreateIndex
CREATE INDEX "outreach_messages_invitationId_createdAt_idx" ON "outreach_messages"("invitationId", "createdAt");

-- CreateIndex
CREATE INDEX "outreach_messages_campaignId_recipientEmail_idx" ON "outreach_messages"("campaignId", "recipientEmail");

-- CreateIndex
CREATE INDEX "campaign_offers_status_expiresAt_idx" ON "campaign_offers"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "campaign_offers_campaignId_creatorUserId_idx" ON "campaign_offers"("campaignId", "creatorUserId");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_offers_invitationId_round_key" ON "campaign_offers"("invitationId", "round");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_creator_terms_offerId_key" ON "campaign_creator_terms"("offerId");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_creator_terms_campaignId_creatorUserId_key" ON "campaign_creator_terms"("campaignId", "creatorUserId");

-- CreateIndex
CREATE UNIQUE INDEX "creator_brand_mutes_creatorUserId_organizationId_key" ON "creator_brand_mutes"("creatorUserId", "organizationId");

-- AddForeignKey
ALTER TABLE "outreach_messages" ADD CONSTRAINT "outreach_messages_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outreach_messages" ADD CONSTRAINT "outreach_messages_invitationId_fkey" FOREIGN KEY ("invitationId") REFERENCES "campaign_invitations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outreach_messages" ADD CONSTRAINT "outreach_messages_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "campaign_offers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_offers" ADD CONSTRAINT "campaign_offers_invitationId_fkey" FOREIGN KEY ("invitationId") REFERENCES "campaign_invitations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_creator_terms" ADD CONSTRAINT "campaign_creator_terms_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_creator_terms" ADD CONSTRAINT "campaign_creator_terms_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "campaign_offers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Offers and agreed terms are whole posts and non-negative amounts.
ALTER TABLE "campaign_offers" ADD CONSTRAINT "campaign_offers_terms_check" CHECK ("postCount" >= 1 AND ("rewardAmount" IS NULL OR "rewardAmount" >= 0) AND "round" BETWEEN 1 AND 3);
ALTER TABLE "campaign_creator_terms" ADD CONSTRAINT "campaign_creator_terms_check" CHECK ("postCount" >= 1 AND ("rewardAmount" IS NULL OR "rewardAmount" >= 0));
