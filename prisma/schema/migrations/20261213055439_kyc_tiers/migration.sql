-- CreateEnum
CREATE TYPE "WithdrawalSpeed" AS ENUM ('STANDARD', 'INSTANT');

-- CreateEnum
CREATE TYPE "IdDocumentType" AS ENUM ('NATIONAL_ID', 'PASSPORT');

-- AlterTable
ALTER TABLE "withdrawals" ADD COLUMN     "feeAmount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "payoutProvider" TEXT,
ADD COLUMN     "providerPayoutId" TEXT,
ADD COLUMN     "speed" "WithdrawalSpeed" NOT NULL DEFAULT 'STANDARD';

-- CreateTable
CREATE TABLE "creator_kyc" (
    "id" UUID NOT NULL,
    "creatorUserId" UUID NOT NULL,
    "idDocumentType" "IdDocumentType",
    "idDocumentCheckedAt" TIMESTAMP(3),
    "idDocumentCheckedByUserId" UUID,
    "mawthooqLicenceNumber" TEXT,
    "monthlyLimitOverrideSar" INTEGER,
    "instantDailyLimitOverrideSar" INTEGER,
    "overrideNote" TEXT,
    "overrideByUserId" UUID,
    "overrideAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "creator_kyc_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "creator_kyc_creatorUserId_key" ON "creator_kyc"("creatorUserId");
