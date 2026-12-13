import { Injectable } from '@nestjs/common';
import { PrismaService } from '@platform/database/prisma.service';

const WINDOW_MS = 60 * 1000;

export interface RateDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the current window ends and the count starts again. */
  resetSeconds: number;
}

/**
 * Requests per key per minute, counted in Postgres (one row per key per minute) so every
 * API process shares the same count. A fixed window: simple, and at worst lets a key
 * send twice its limit across a minute boundary.
 */
@Injectable()
export class RateLimiterService {
  constructor(private readonly prisma: PrismaService) {}

  async hit(apiKeyId: string, limit: number, now = new Date()): Promise<RateDecision> {
    const windowStart = new Date(Math.floor(now.getTime() / WINDOW_MS) * WINDOW_MS);
    // Prisma keeps DateTime columns as UTC wall time without a zone; pass the window the
    // same way, or a non-UTC database session would shift it into a different row.
    const windowUtc = windowStart.toISOString().replace('Z', '');
    const [row] = await this.prisma.$queryRaw<{ count: number }[]>`
      INSERT INTO "api_rate_windows" ("apiKeyId", "windowStart", "count")
      VALUES (${apiKeyId}::uuid, ${windowUtc}::timestamp, 1)
      ON CONFLICT ("apiKeyId", "windowStart")
      DO UPDATE SET "count" = "api_rate_windows"."count" + 1
      RETURNING "count"`;
    const count = Number(row.count);
    const resetSeconds = Math.max(
      1,
      Math.ceil((windowStart.getTime() + WINDOW_MS - now.getTime()) / 1000),
    );
    return {
      allowed: count <= limit,
      limit,
      remaining: Math.max(0, limit - count),
      resetSeconds,
    };
  }

  /** Drops windows older than an hour. */
  async purge(now = new Date()): Promise<number> {
    const { count } = await this.prisma.apiRateWindow.deleteMany({
      where: { windowStart: { lt: new Date(now.getTime() - 60 * WINDOW_MS) } },
    });
    return count;
  }
}
