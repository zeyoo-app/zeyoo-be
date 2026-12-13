-- CreateEnum
CREATE TYPE "SsoProtocol" AS ENUM ('SAML', 'OIDC');

-- CreateEnum
CREATE TYPE "SsoProviderKind" AS ENUM ('ENTRA_ID', 'GOOGLE_WORKSPACE', 'OKTA', 'OTHER');

-- CreateTable
CREATE TABLE "iam_organization_sso" (
    "organizationId" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "enforced" BOOLEAN NOT NULL DEFAULT false,
    "defaultRole" "OrgRole" NOT NULL DEFAULT 'MEMBER',
    "protocol" "SsoProtocol",
    "providerKind" "SsoProviderKind",
    "samlMetadataUrl" TEXT,
    "oidcIssuer" TEXT,
    "oidcClientId" TEXT,
    "brokerClientId" TEXT,
    "connectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "iam_organization_sso_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "iam_sso_domains" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "domain" TEXT NOT NULL,
    "verificationToken" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "iam_sso_domains_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "iam_sso_identities" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "subject" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSignInAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "iam_sso_identities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "iam_sso_logins" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "stateHash" TEXT NOT NULL,
    "brokerCodeVerifier" TEXT NOT NULL,
    "clientCodeChallenge" TEXT NOT NULL,
    "clientRedirectUri" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "handoffCodeHash" TEXT,
    "userId" UUID,
    "isNewUser" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "iam_sso_logins_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "iam_sso_domains_domain_idx" ON "iam_sso_domains"("domain");

-- CreateIndex
CREATE UNIQUE INDEX "iam_sso_domains_organizationId_domain_key" ON "iam_sso_domains"("organizationId", "domain");

-- CreateIndex
CREATE INDEX "iam_sso_identities_userId_idx" ON "iam_sso_identities"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "iam_sso_identities_organizationId_subject_key" ON "iam_sso_identities"("organizationId", "subject");

-- CreateIndex
CREATE UNIQUE INDEX "iam_sso_logins_stateHash_key" ON "iam_sso_logins"("stateHash");

-- CreateIndex
CREATE UNIQUE INDEX "iam_sso_logins_handoffCodeHash_key" ON "iam_sso_logins"("handoffCodeHash");

-- CreateIndex
CREATE INDEX "iam_sso_logins_organizationId_idx" ON "iam_sso_logins"("organizationId");

-- AddForeignKey
ALTER TABLE "iam_organization_sso" ADD CONSTRAINT "iam_organization_sso_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "iam_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iam_sso_domains" ADD CONSTRAINT "iam_sso_domains_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "iam_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iam_sso_identities" ADD CONSTRAINT "iam_sso_identities_userId_fkey" FOREIGN KEY ("userId") REFERENCES "iam_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "iam_sso_logins" ADD CONSTRAINT "iam_sso_logins_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "iam_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
