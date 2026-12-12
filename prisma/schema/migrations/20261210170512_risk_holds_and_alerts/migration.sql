-- Risk-scaled payout delay (earning holds) and per-campaign creator risk for brand alerts.

-- CreateTable
CREATE TABLE "creator_risk_states" (
    "campaignId" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "level" "RiskLevel" NOT NULL,
    "raisedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "creator_risk_states_pkey" PRIMARY KEY ("campaignId","creatorUserId")
);

-- CreateTable
CREATE TABLE "earning_holds" (
    "id" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "amount" INTEGER NOT NULL,
    "currencyCode" TEXT NOT NULL,
    "riskLevel" "RiskLevel" NOT NULL,
    "availableAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "earning_holds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "creator_risk_states_creatorUserId_idx" ON "creator_risk_states"("creatorUserId");

-- CreateIndex
CREATE INDEX "earning_holds_creatorUserId_availableAt_idx" ON "earning_holds"("creatorUserId", "availableAt");
