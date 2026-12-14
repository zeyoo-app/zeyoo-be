import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { sha256Hex } from '@platform/security/hashing';
import { apiErrors } from '../errors';

/** How long a POST's first response is replayed for the same Idempotency-Key. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

export type IdempotencyClaim =
  { kind: 'claimed'; id: string } | { kind: 'replay'; status: number; body: unknown };

/**
 * Stripe-style safe retries: the first POST with a given key runs; a repeat within 24
 * hours gets the stored response instead of running again. The same key with a
 * different request is refused, and a repeat that arrives while the first is still
 * running gets 409.
 */
@Injectable()
export class IdempotencyService {
  constructor(private readonly prisma: PrismaService) {}

  async claim(
    apiKeyId: string,
    key: string,
    request: { method: string; path: string; body: unknown },
    now = new Date(),
  ): Promise<IdempotencyClaim> {
    const requestHash = sha256Hex(
      `${request.method} ${request.path}\n${JSON.stringify(request.body ?? null)}`,
    );
    const data = {
      apiKeyId,
      key,
      method: request.method,
      path: request.path,
      requestHash,
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
    };
    try {
      const row = await this.prisma.apiIdempotencyKey.create({ data, select: { id: true } });
      return { kind: 'claimed', id: row.id };
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
        throw error;
      }
    }
    const existing = await this.prisma.apiIdempotencyKey.findUnique({
      where: { apiKeyId_key: { apiKeyId, key } },
    });
    if (!existing) {
      // Deleted between our insert and read (the first attempt failed): try once more.
      return this.claim(apiKeyId, key, request, now);
    }
    if (existing.expiresAt <= now) {
      await this.prisma.apiIdempotencyKey.deleteMany({ where: { id: existing.id } });
      return this.claim(apiKeyId, key, request, now);
    }
    if (existing.requestHash !== requestHash) {
      throw apiErrors.idempotencyKeyReused();
    }
    if (existing.responseStatus === null) {
      throw apiErrors.idempotencyInProgress();
    }
    return { kind: 'replay', status: existing.responseStatus, body: existing.responseBody };
  }

  async complete(id: string, status: number, body: unknown): Promise<void> {
    await this.prisma.apiIdempotencyKey.update({
      where: { id },
      data: {
        responseStatus: status,
        // Stored as it went over the wire (dates as ISO strings), so a replay matches.
        responseBody: JSON.parse(JSON.stringify(body ?? null)) as Prisma.InputJsonValue,
      },
    });
  }

  /** The request failed: forget the key so a corrected retry can run. */
  async release(id: string): Promise<void> {
    await this.prisma.apiIdempotencyKey.deleteMany({ where: { id } });
  }

  async purge(now = new Date()): Promise<number> {
    const { count } = await this.prisma.apiIdempotencyKey.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    return count;
  }
}
