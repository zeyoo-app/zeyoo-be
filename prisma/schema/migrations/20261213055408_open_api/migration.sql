-- CreateEnum
CREATE TYPE "WebhookDeliveryStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED');

-- AlterTable
ALTER TABLE "iam_api_keys" ADD COLUMN     "createdByUserId" UUID;

-- CreateTable
CREATE TABLE "api_access_settings" (
    "organizationId" UUID NOT NULL,
    "writeAccess" BOOLEAN NOT NULL DEFAULT false,
    "enterpriseLimits" BOOLEAN NOT NULL DEFAULT false,
    "updatedByStaffId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "api_access_settings_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "api_rate_windows" (
    "apiKeyId" UUID NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "api_rate_windows_pkey" PRIMARY KEY ("apiKeyId","windowStart")
);

-- CreateTable
CREATE TABLE "api_idempotency_keys" (
    "id" UUID NOT NULL,
    "apiKeyId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "responseStatus" INTEGER,
    "responseBody" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "api_idempotency_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_request_logs" (
    "id" UUID NOT NULL,
    "apiKeyId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "method" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "status" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_request_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_webhook_endpoints" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "url" TEXT NOT NULL,
    "description" TEXT,
    "events" TEXT[],
    "secret" TEXT NOT NULL,
    "disabledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "api_webhook_endpoints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_webhook_deliveries" (
    "id" UUID NOT NULL,
    "endpointId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "WebhookDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lastAttemptAt" TIMESTAMP(3),
    "responseStatus" INTEGER,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "api_webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "api_rate_windows_windowStart_idx" ON "api_rate_windows"("windowStart");

-- CreateIndex
CREATE INDEX "api_idempotency_keys_expiresAt_idx" ON "api_idempotency_keys"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "api_idempotency_keys_apiKeyId_key_key" ON "api_idempotency_keys"("apiKeyId", "key");

-- CreateIndex
CREATE INDEX "api_request_logs_apiKeyId_createdAt_idx" ON "api_request_logs"("apiKeyId", "createdAt");

-- CreateIndex
CREATE INDEX "api_request_logs_organizationId_createdAt_idx" ON "api_request_logs"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "api_request_logs_createdAt_idx" ON "api_request_logs"("createdAt");

-- CreateIndex
CREATE INDEX "api_webhook_endpoints_organizationId_idx" ON "api_webhook_endpoints"("organizationId");

-- CreateIndex
CREATE INDEX "api_webhook_deliveries_status_nextAttemptAt_idx" ON "api_webhook_deliveries"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "api_webhook_deliveries_endpointId_createdAt_idx" ON "api_webhook_deliveries"("endpointId", "createdAt");

-- CreateIndex
CREATE INDEX "api_webhook_deliveries_organizationId_createdAt_idx" ON "api_webhook_deliveries"("organizationId", "createdAt");

-- AddForeignKey
ALTER TABLE "api_rate_windows" ADD CONSTRAINT "api_rate_windows_apiKeyId_fkey" FOREIGN KEY ("apiKeyId") REFERENCES "iam_api_keys"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_idempotency_keys" ADD CONSTRAINT "api_idempotency_keys_apiKeyId_fkey" FOREIGN KEY ("apiKeyId") REFERENCES "iam_api_keys"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_request_logs" ADD CONSTRAINT "api_request_logs_apiKeyId_fkey" FOREIGN KEY ("apiKeyId") REFERENCES "iam_api_keys"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_webhook_deliveries" ADD CONSTRAINT "api_webhook_deliveries_endpointId_fkey" FOREIGN KEY ("endpointId") REFERENCES "api_webhook_endpoints"("id") ON DELETE CASCADE ON UPDATE CASCADE;
