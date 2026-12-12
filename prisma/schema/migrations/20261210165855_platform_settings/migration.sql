-- Admin-editable platform fees and payout timing, plus per-company fee agreements.

-- CreateTable
CREATE TABLE "platform_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "cashFeeBps" INTEGER NOT NULL DEFAULT 500,
    "riskDelayLowDays" INTEGER NOT NULL DEFAULT 0,
    "riskDelayMediumDays" INTEGER NOT NULL DEFAULT 7,
    "riskDelayHighDays" INTEGER NOT NULL DEFAULT 14,
    "updatedByUserId" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_fee_overrides" (
    "organizationId" UUID NOT NULL,
    "cashFeeBps" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "setByUserId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organization_fee_overrides_pkey" PRIMARY KEY ("organizationId")
);
