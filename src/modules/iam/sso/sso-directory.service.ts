import { Injectable } from '@nestjs/common';
import { OrgRole } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { SsoBroker } from './sso-broker';
import { emailDomain } from './sso-domain';

/** An organization that signs people on a domain in through its identity provider. */
export interface ActiveSsoOrganization {
  organizationId: string;
  organizationName: string;
  enforced: boolean;
  defaultRole: OrgRole;
}

/**
 * Answers "who handles SSO for this domain?". A domain counts only when it is
 * verified, staff have switched SSO on for the organization, a provider is
 * connected, and this server can reach Polis.
 */
@Injectable()
export class SsoDirectory {
  constructor(
    private readonly prisma: PrismaService,
    private readonly broker: SsoBroker,
  ) {}

  async forEmail(email: string | null | undefined): Promise<ActiveSsoOrganization | null> {
    const domain = email ? emailDomain(email) : null;
    return domain ? this.forDomain(domain) : null;
  }

  async forDomain(domain: string): Promise<ActiveSsoOrganization | null> {
    if (!this.broker.isConfigured()) {
      return null;
    }
    const claim = await this.prisma.ssoDomain.findFirst({
      where: {
        domain,
        verifiedAt: { not: null },
        organization: { sso: { enabled: true, brokerClientId: { not: null } } },
      },
      include: { organization: { select: { name: true, sso: true } } },
    });
    const settings = claim?.organization.sso;
    if (!claim || !settings) {
      return null;
    }
    return {
      organizationId: claim.organizationId,
      organizationName: claim.organization.name,
      enforced: settings.enforced,
      defaultRole: settings.defaultRole,
    };
  }

  /** Whether the organization holds this domain verified (used to trust an IdP's email). */
  async ownsVerifiedDomain(organizationId: string, domain: string): Promise<boolean> {
    const claim = await this.prisma.ssoDomain.findFirst({
      where: { organizationId, domain, verifiedAt: { not: null } },
      select: { id: true },
    });
    return claim !== null;
  }
}
