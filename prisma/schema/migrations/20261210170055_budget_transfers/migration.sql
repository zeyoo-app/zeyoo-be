-- Budget reallocation between a brand's campaigns, with its audit record.

-- AlterTable
ALTER TABLE "campaign_fundings" ADD COLUMN     "budgetTransferId" UUID;

-- AlterTable
ALTER TABLE "campaign_refunds" ADD COLUMN     "budgetTransferId" UUID;

-- CreateTable
CREATE TABLE "budget_transfers" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "fromCampaignId" UUID NOT NULL,
    "toCampaignId" UUID,
    "amount" INTEGER NOT NULL,
    "currencyCode" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdByUserId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "budget_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "budget_transfers_organizationId_idx" ON "budget_transfers"("organizationId");

-- CreateIndex
CREATE INDEX "budget_transfers_fromCampaignId_idx" ON "budget_transfers"("fromCampaignId");

-- CreateIndex
CREATE INDEX "budget_transfers_toCampaignId_idx" ON "budget_transfers"("toCampaignId");
