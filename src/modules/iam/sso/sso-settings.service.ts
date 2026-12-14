import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { OrgRole, OrganizationSso, SsoDomain, SsoProtocol, SsoProviderKind } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '@platform/database/prisma.service';
import { MembershipService } from '../services/membership.service';
import { DnsTxtResolver } from './dns-txt-resolver';
import { SsoBroker } from './sso-broker';
import { VERIFICATION_PREFIX, isPublicEmailDomain, normalizeDomain } from './sso-domain';
import { SSO_ERROR } from './sso-errors';
import { SaveSsoConnectionDto } from './sso.dto';

const MAX_DOMAINS = 10;

export interface SsoDomainView {
  id: string;
  domain: string;
  verified: boolean;
  verifiedAt: Date | null;
  lastCheckedAt: Date | null;
  /** Publish a TXT record on this name… */
  txtRecordName: string;
  /** …with exactly this value. */
  txtRecordValue: string;
}

export interface SsoConnectionView {
  protocol: SsoProtocol;
  providerKind: SsoProviderKind | null;
  samlMetadataUrl: string | null;
  oidcIssuer: string | null;
  oidcClientId: string | null;
  connectedAt: Date | null;
}

export interface OrganizationSsoView {
  /** Staff have switched SSO on for this organization (a paid feature). */
  enabled: boolean;
  /** This server has a Polis service configured. */
  serverConfigured: boolean;
  enforced: boolean;
  defaultRole: OrgRole;
  connection: SsoConnectionView | null;
  domains: SsoDomainView[];
  /** What the owner pastes into their identity provider. */
  serviceProvider: { acsUrl: string; entityId: string; oidcRedirectUrl: string };
}

/** Owner-facing SSO setup, plus the staff switch that makes it available. */
@Injectable()
export class SsoSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly memberships: MembershipService,
    private readonly broker: SsoBroker,
    private readonly dns: DnsTxtResolver,
  ) {}

  async getForOwner(organizationId: string, userId: string): Promise<OrganizationSsoView> {
    await this.memberships.assertOwner(organizationId, userId);
    return this.view(organizationId);
  }

  /** Back office: turns the feature on or off for an organization. */
  async setEnabledByStaff(organizationId: string, enabled: boolean): Promise<OrganizationSsoView> {
    const exists = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });
    if (!exists) {
      throw new NotFoundException('Organization not found.');
    }
    await this.prisma.organizationSso.upsert({
      where: { organizationId },
      create: { organizationId, enabled },
      update: { enabled },
    });
    return this.view(organizationId);
  }

  async addDomain(
    organizationId: string,
    userId: string,
    input: string,
  ): Promise<OrganizationSsoView> {
    await this.assertOwnerWithAccess(organizationId, userId);
    const domain = normalizeDomain(input);
    if (!domain) {
      throw new BadRequestException('Enter a domain like acme.com.');
    }
    if (isPublicEmailDomain(domain)) {
      throw new BadRequestException('Public email domains cannot be used for SSO.');
    }
    const [count, existing, heldElsewhere] = await Promise.all([
      this.prisma.ssoDomain.count({ where: { organizationId } }),
      this.prisma.ssoDomain.findUnique({
        where: { organizationId_domain: { organizationId, domain } },
      }),
      this.verifiedByAnother(organizationId, domain),
    ]);
    if (existing) {
      throw new ConflictException('This domain is already on your list.');
    }
    if (heldElsewhere) {
      throw new ConflictException('This domain is already verified by another organization.');
    }
    if (count >= MAX_DOMAINS) {
      throw new ConflictException(`An organization can add up to ${MAX_DOMAINS} domains.`);
    }
    await this.prisma.ssoDomain.create({
      data: { organizationId, domain, verificationToken: randomBytes(16).toString('hex') },
    });
    return this.view(organizationId);
  }

  /** Checks DNS now for the TXT record; marks the domain verified when it is there. */
  async verifyDomain(
    organizationId: string,
    userId: string,
    domainId: string,
  ): Promise<OrganizationSsoView> {
    await this.assertOwnerWithAccess(organizationId, userId);
    const claim = await this.domainInOrg(organizationId, domainId);
    if (claim.verifiedAt) {
      return this.view(organizationId);
    }

    const records = await this.dns.resolveTxt(claim.domain);
    const expected = `${VERIFICATION_PREFIX}${claim.verificationToken}`;
    const found = records.some((record) => record.trim() === expected);
    if (found && (await this.verifiedByAnother(organizationId, claim.domain))) {
      throw new ConflictException('This domain is already verified by another organization.');
    }
    await this.prisma.ssoDomain.update({
      where: { id: claim.id },
      data: { lastCheckedAt: new Date(), ...(found ? { verifiedAt: new Date() } : {}) },
    });
    return this.view(organizationId);
  }

  async removeDomain(
    organizationId: string,
    userId: string,
    domainId: string,
  ): Promise<OrganizationSsoView> {
    await this.memberships.assertOwner(organizationId, userId);
    const claim = await this.domainInOrg(organizationId, domainId);
    await this.prisma.ssoDomain.delete({ where: { id: claim.id } });
    // Enforcement needs a verified domain to mean anything; drop it with the last one.
    const remaining = await this.prisma.ssoDomain.count({
      where: { organizationId, verifiedAt: { not: null } },
    });
    if (remaining === 0) {
      await this.prisma.organizationSso.updateMany({
        where: { organizationId },
        data: { enforced: false },
      });
    }
    return this.view(organizationId);
  }

  async saveConnection(
    organizationId: string,
    userId: string,
    dto: SaveSsoConnectionDto,
  ): Promise<OrganizationSsoView> {
    await this.assertOwnerWithAccess(organizationId, userId);
    const saml = dto.protocol === 'SAML';
    const brokerClientId = await this.broker.saveConnection(
      organizationId,
      saml
        ? { protocol: 'SAML', metadataUrl: dto.metadataUrl, metadataXml: dto.metadataXml }
        : {
            protocol: 'OIDC',
            issuer: dto.issuer ?? '',
            clientId: dto.clientId ?? '',
            clientSecret: dto.clientSecret ?? '',
          },
    );
    const summary = {
      protocol: dto.protocol,
      providerKind: dto.providerKind,
      samlMetadataUrl: saml ? (dto.metadataUrl ?? null) : null,
      oidcIssuer: saml ? null : (dto.issuer ?? null),
      oidcClientId: saml ? null : (dto.clientId ?? null),
      brokerClientId,
      connectedAt: new Date(),
    };
    await this.prisma.organizationSso.update({ where: { organizationId }, data: summary });
    return this.view(organizationId);
  }

  async removeConnection(organizationId: string, userId: string): Promise<OrganizationSsoView> {
    await this.memberships.assertOwner(organizationId, userId);
    const settings = await this.prisma.organizationSso.findUnique({ where: { organizationId } });
    if (settings?.brokerClientId) {
      await this.broker.deleteConnection(organizationId);
    }
    await this.prisma.organizationSso.updateMany({
      where: { organizationId },
      data: {
        protocol: null,
        providerKind: null,
        samlMetadataUrl: null,
        oidcIssuer: null,
        oidcClientId: null,
        brokerClientId: null,
        connectedAt: null,
        enforced: false,
      },
    });
    return this.view(organizationId);
  }

  async updatePolicy(
    organizationId: string,
    userId: string,
    input: { enforced?: boolean; defaultRole?: OrgRole },
  ): Promise<OrganizationSsoView> {
    const settings = await this.assertOwnerWithAccess(organizationId, userId);
    if (input.enforced) {
      const verified = await this.prisma.ssoDomain.count({
        where: { organizationId, verifiedAt: { not: null } },
      });
      if (!settings.brokerClientId || verified === 0) {
        throw new ConflictException(
          'Connect your identity provider and verify a domain before enforcing SSO.',
        );
      }
    }
    await this.prisma.organizationSso.update({
      where: { organizationId },
      data: { enforced: input.enforced, defaultRole: input.defaultRole },
    });
    return this.view(organizationId);
  }

  private async view(organizationId: string): Promise<OrganizationSsoView> {
    const [settings, domains] = await Promise.all([
      this.prisma.organizationSso.findUnique({ where: { organizationId } }),
      this.prisma.ssoDomain.findMany({ where: { organizationId }, orderBy: { createdAt: 'asc' } }),
    ]);
    return {
      enabled: settings?.enabled ?? false,
      serverConfigured: this.broker.isConfigured(),
      enforced: settings?.enforced ?? false,
      defaultRole: settings?.defaultRole ?? 'MEMBER',
      connection: settings ? connectionView(settings) : null,
      domains: domains.map(domainView),
      serviceProvider: this.broker.serviceProviderDetails(),
    };
  }

  /** Owner check plus the staff switch; returns the settings row. */
  private async assertOwnerWithAccess(
    organizationId: string,
    userId: string,
  ): Promise<OrganizationSso> {
    await this.memberships.assertOwner(organizationId, userId);
    const settings = await this.prisma.organizationSso.findUnique({ where: { organizationId } });
    if (!settings?.enabled) {
      throw new ForbiddenException({
        code: SSO_ERROR.ssoNotAvailable,
        message: 'Single sign-on is not included in your plan. Contact Zeyoo to turn it on.',
      });
    }
    return settings;
  }

  private async domainInOrg(organizationId: string, domainId: string): Promise<SsoDomain> {
    const claim = await this.prisma.ssoDomain.findUnique({ where: { id: domainId } });
    if (!claim || claim.organizationId !== organizationId) {
      throw new NotFoundException('Domain not found.');
    }
    return claim;
  }

  private async verifiedByAnother(organizationId: string, domain: string): Promise<boolean> {
    const other = await this.prisma.ssoDomain.findFirst({
      where: { domain, verifiedAt: { not: null }, organizationId: { not: organizationId } },
      select: { id: true },
    });
    return other !== null;
  }
}

function connectionView(settings: OrganizationSso): SsoConnectionView | null {
  if (!settings.protocol || !settings.brokerClientId) {
    return null;
  }
  return {
    protocol: settings.protocol,
    providerKind: settings.providerKind,
    samlMetadataUrl: settings.samlMetadataUrl,
    oidcIssuer: settings.oidcIssuer,
    oidcClientId: settings.oidcClientId,
    connectedAt: settings.connectedAt,
  };
}

function domainView(claim: SsoDomain): SsoDomainView {
  return {
    id: claim.id,
    domain: claim.domain,
    verified: claim.verifiedAt !== null,
    verifiedAt: claim.verifiedAt,
    lastCheckedAt: claim.lastCheckedAt,
    txtRecordName: claim.domain,
    txtRecordValue: `${VERIFICATION_PREFIX}${claim.verificationToken}`,
  };
}
