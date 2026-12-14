import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@platform/database/prisma.service';
import {
  ALL_SCOPES,
  ApiScope,
  ENTERPRISE_RATE_LIMIT,
  STANDARD_RATE_LIMIT,
  WRITE_SCOPES,
} from '../scopes';

/** An organization's Open API flags, as staff set them. */
export interface ApiAccess {
  organizationId: string;
  /** Write and review scopes are allowed. */
  writeAccess: boolean;
  /** 600 requests a minute per key instead of 60. */
  enterpriseLimits: boolean;
  requestsPerMinute: number;
}

/** What the brand's Settings → API page shows about its access. */
export interface ApiAccessOverview extends ApiAccess {
  scopes: { scope: ApiScope; requiresWriteAccess: boolean; available: boolean }[];
}

export interface ApiAccessChange {
  writeAccess?: boolean;
  enterpriseLimits?: boolean;
}

@Injectable()
export class ApiAccessService {
  constructor(private readonly prisma: PrismaService) {}

  async forOrganization(organizationId: string): Promise<ApiAccess> {
    const row = await this.prisma.apiAccessSettings.findUnique({ where: { organizationId } });
    const writeAccess = row?.writeAccess ?? false;
    const enterpriseLimits = row?.enterpriseLimits ?? false;
    return {
      organizationId,
      writeAccess,
      enterpriseLimits,
      requestsPerMinute: enterpriseLimits ? ENTERPRISE_RATE_LIMIT : STANDARD_RATE_LIMIT,
    };
  }

  async overview(organizationId: string): Promise<ApiAccessOverview> {
    const access = await this.forOrganization(organizationId);
    return {
      ...access,
      scopes: ALL_SCOPES.map((scope) => ({
        scope,
        requiresWriteAccess: WRITE_SCOPES.has(scope),
        available: access.writeAccess || !WRITE_SCOPES.has(scope),
      })),
    };
  }

  /** Staff only: switches the organization's flags. */
  async update(
    organizationId: string,
    change: ApiAccessChange,
    staffId: string,
  ): Promise<ApiAccess> {
    const exists = await this.prisma.organization.count({ where: { id: organizationId } });
    if (exists === 0) {
      throw new NotFoundException('Organization not found.');
    }
    await this.prisma.apiAccessSettings.upsert({
      where: { organizationId },
      create: { organizationId, ...change, updatedByStaffId: staffId },
      update: { ...change, updatedByStaffId: staffId },
    });
    return this.forOrganization(organizationId);
  }

  /** The scopes in the list that this organization may not use. */
  blockedScopes(access: ApiAccess, scopes: readonly string[]): string[] {
    if (access.writeAccess) return [];
    return scopes.filter((scope) => WRITE_SCOPES.has(scope as ApiScope));
  }
}
