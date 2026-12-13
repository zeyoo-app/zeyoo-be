import { BadRequestException, Injectable } from '@nestjs/common';
import { ApiKey, Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '@platform/database/prisma.service';
import { sha256Hex } from '@platform/security/hashing';
import { MembershipService, OrganizationService } from '@modules/iam/iam.public';
import { apiErrors } from '../errors';
import { API_KEY_PREFIX, isApiScope } from '../scopes';
import { ApiAccessService } from './api-access.service';

export type PublicApiKey = Omit<ApiKey, 'keyHash'>;

export interface CreatedApiKey {
  apiKey: PublicApiKey;
  /** The full secret, shown to the caller exactly once. */
  plaintext: string;
}

/** A key as staff see it in the admin tool, with its organization and recent use. */
export interface AdminApiKeyRow extends PublicApiKey {
  organizationName: string;
  requestsLast24h: number;
}

export interface ApiRequestLogRow {
  id: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
  createdAt: Date;
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

const PREFIX_BYTES = 6;
const SECRET_BYTES = 24;
const MAX_ACTIVE_KEYS = 25;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PAGE_SIZE = 100;
// lastUsedAt is a hint for the brand, so it is written at most once a minute per key.
const LAST_USED_RESOLUTION_MS = 60 * 1000;

const PUBLIC_FIELDS = {
  id: true,
  organizationId: true,
  name: true,
  prefix: true,
  scopes: true,
  createdByUserId: true,
  lastUsedAt: true,
  revokedAt: true,
  createdAt: true,
} as const;

function paging(page = 1, pageSize = 25): { page: number; pageSize: number; skip: number } {
  const size = Math.min(Math.max(pageSize, 1), MAX_PAGE_SIZE);
  const current = Math.max(page, 1);
  return { page: current, pageSize: size, skip: (current - 1) * size };
}

/**
 * Creates, lists and revokes an organization's Open API keys, and turns a presented
 * key back into its record. Only the SHA-256 of a key is stored.
 */
@Injectable()
export class ApiKeysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly memberships: MembershipService,
    private readonly organizations: OrganizationService,
    private readonly access: ApiAccessService,
  ) {}

  async create(
    organizationId: string,
    requesterId: string,
    name: string,
    scopes: string[],
  ): Promise<CreatedApiKey> {
    await this.memberships.assertOwner(organizationId, requesterId);
    const unique = [...new Set(scopes)];
    const unknown = unique.filter((scope) => !isApiScope(scope));
    if (unknown.length > 0) {
      throw new BadRequestException(`Unknown scope(s): ${unknown.join(', ')}.`);
    }
    const blocked = this.access.blockedScopes(
      await this.access.forOrganization(organizationId),
      unique,
    );
    if (blocked.length > 0) {
      throw apiErrors.writeAccessRequired();
    }
    const active = await this.prisma.apiKey.count({ where: { organizationId, revokedAt: null } });
    if (active >= MAX_ACTIVE_KEYS) {
      throw new BadRequestException(
        `An organization can have at most ${MAX_ACTIVE_KEYS} active keys. Revoke one first.`,
      );
    }

    const prefix = `${API_KEY_PREFIX}${randomBytes(PREFIX_BYTES).toString('hex')}`;
    const secret = randomBytes(SECRET_BYTES).toString('base64url');
    const plaintext = `${prefix}_${secret}`;
    const apiKey = await this.prisma.apiKey.create({
      data: {
        organizationId,
        name,
        scopes: unique,
        prefix,
        keyHash: sha256Hex(plaintext),
        createdByUserId: requesterId,
      },
      select: PUBLIC_FIELDS,
    });
    return { apiKey, plaintext };
  }

  async list(organizationId: string, requesterId: string): Promise<PublicApiKey[]> {
    await this.memberships.assertOwner(organizationId, requesterId);
    return this.prisma.apiKey.findMany({
      where: { organizationId },
      select: PUBLIC_FIELDS,
      orderBy: { createdAt: 'desc' },
    });
  }

  async revoke(organizationId: string, requesterId: string, apiKeyId: string): Promise<void> {
    await this.memberships.assertOwner(organizationId, requesterId);
    await this.prisma.apiKey.updateMany({
      where: { id: apiKeyId, organizationId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /** The live key a caller presented, or null for an unknown or revoked one. */
  async authenticate(plaintext: string): Promise<ApiKey | null> {
    if (!plaintext.startsWith(API_KEY_PREFIX)) return null;
    const key = await this.prisma.apiKey.findUnique({ where: { keyHash: sha256Hex(plaintext) } });
    if (!key || key.revokedAt) return null;
    return key;
  }

  async touch(apiKeyId: string): Promise<void> {
    const stale = new Date(Date.now() - LAST_USED_RESOLUTION_MS);
    await this.prisma.apiKey.updateMany({
      where: { id: apiKeyId, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: stale } }] },
      data: { lastUsedAt: new Date() },
    });
  }

  /**
   * The member a key acts as when it calls the existing services: whoever created it,
   * or one of the organization's owners once that person has left. Null when the
   * organization has no owner to act for.
   */
  async actingUserId(key: ApiKey): Promise<string | null> {
    if (
      key.createdByUserId &&
      (await this.organizations.isMember(key.organizationId, key.createdByUserId))
    ) {
      return key.createdByUserId;
    }
    const [owner] = await this.memberships.ownerUserIds(key.organizationId);
    return owner ?? null;
  }

  // ---- Staff (admin tool) ----

  async listAll(query: {
    page?: number;
    pageSize?: number;
    organizationId?: string;
    status?: 'active' | 'revoked';
    search?: string;
  }): Promise<Page<AdminApiKeyRow>> {
    const { page, pageSize, skip } = paging(query.page, query.pageSize);
    const where: Prisma.ApiKeyWhereInput = {
      ...(query.organizationId ? { organizationId: query.organizationId } : {}),
      ...(query.status === 'active' ? { revokedAt: null } : {}),
      ...(query.status === 'revoked' ? { revokedAt: { not: null } } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { prefix: { startsWith: query.search } },
              { organization: { name: { contains: query.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };
    const since = new Date(Date.now() - DAY_MS);
    const [rows, total] = await Promise.all([
      this.prisma.apiKey.findMany({
        where,
        select: { ...PUBLIC_FIELDS, organization: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
      }),
      this.prisma.apiKey.count({ where }),
    ]);
    const counts = await this.prisma.apiRequestLog.groupBy({
      by: ['apiKeyId'],
      where: { apiKeyId: { in: rows.map((row) => row.id) }, createdAt: { gte: since } },
      _count: { _all: true },
    });
    const countByKey = new Map(counts.map((count) => [count.apiKeyId, count._count._all]));
    return {
      items: rows.map(({ organization, ...key }) => ({
        ...key,
        organizationName: organization.name,
        requestsLast24h: countByKey.get(key.id) ?? 0,
      })),
      total,
      page,
      pageSize,
    };
  }

  /** Staff override: revokes any key. */
  async revokeAsStaff(apiKeyId: string): Promise<void> {
    const key = await this.prisma.apiKey.findUnique({ where: { id: apiKeyId } });
    if (!key) throw apiErrors.notFound('API key');
    if (!key.revokedAt) {
      await this.prisma.apiKey.update({ where: { id: apiKeyId }, data: { revokedAt: new Date() } });
    }
  }

  async requestLog(
    apiKeyId: string,
    query: { page?: number; pageSize?: number },
  ): Promise<Page<ApiRequestLogRow>> {
    const { page, pageSize, skip } = paging(query.page, query.pageSize);
    const [items, total] = await Promise.all([
      this.prisma.apiRequestLog.findMany({
        where: { apiKeyId },
        select: {
          id: true,
          method: true,
          route: true,
          status: true,
          durationMs: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
      }),
      this.prisma.apiRequestLog.count({ where: { apiKeyId } }),
    ]);
    return { items, total, page, pageSize };
  }
}
