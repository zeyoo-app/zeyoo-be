import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, WebhookDelivery, WebhookEndpoint } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';
import { SIGNATURE_HEADER, signatureHeader } from './webhook-signature';
import { resolvesToPublicAddress } from '@platform/http/public-url';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * When each retry is due, counted from the event: growing gaps, the last one 24 hours
 * after the event. A delivery that still fails then is marked FAILED.
 */
export const RETRY_SCHEDULE_MS = [
  MINUTE_MS,
  5 * MINUTE_MS,
  30 * MINUTE_MS,
  2 * HOUR_MS,
  5 * HOUR_MS,
  10 * HOUR_MS,
  24 * HOUR_MS,
];

const REQUEST_TIMEOUT_MS = 10 * 1000;
// A claimed delivery is hidden from other workers this long; a crash mid-send retries after it.
const CLAIM_LEASE_MS = 2 * MINUTE_MS;
const BATCH_SIZE = 50;
const MAX_ERROR_CHARS = 500;

export interface WebhookEventPayload {
  id: string;
  type: string;
  /** Unix seconds. */
  created: number;
  organizationId: string;
  data: unknown;
}

/**
 * When a delivery that has now failed `attempts` times should be tried again: the next
 * slot in the schedule that is still ahead (a late run skips missed slots rather than
 * firing them back to back). Null once the 24 hours are used up: give up.
 */
export function nextAttemptAt(createdAt: Date, attempts: number, now: Date): Date | null {
  for (let slot = Math.max(attempts - 1, 0); slot < RETRY_SCHEDULE_MS.length; slot += 1) {
    const at = new Date(createdAt.getTime() + RETRY_SCHEDULE_MS[slot]);
    if (at > now) return at;
  }
  return null;
}

export type FetchFn = typeof fetch;

/**
 * Queues events for every endpoint subscribed to them and sends them, signed. The queue
 * is the api_webhook_deliveries table: a delivery is sent right away and then retried by
 * the scheduled job (OpenApiScheduler) until it succeeds or its 24 hours run out.
 */
@Injectable()
export class WebhookDispatcherService {
  private readonly logger = new Logger(WebhookDispatcherService.name);
  private fetchFn: FetchFn = (input, init) => fetch(input, init);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Tests swap the HTTP client. */
  useFetch(fetchFn: FetchFn): void {
    this.fetchFn = fetchFn;
  }

  private get production(): boolean {
    return this.config.get('NODE_ENV', { infer: true }) === 'production';
  }

  private get sendImmediately(): boolean {
    // The e2e suite drives deliveries itself with runDue(), so they are deterministic.
    return this.config.get('NODE_ENV', { infer: true }) !== 'test';
  }

  /** Queues one event for each of the organization's endpoints that subscribe to it. */
  async emit(organizationId: string, type: string, data: unknown): Promise<number> {
    const endpoints = await this.prisma.webhookEndpoint.findMany({
      where: { organizationId, disabledAt: null, events: { has: type } },
      select: { id: true },
    });
    if (endpoints.length === 0) return 0;
    const ids = await this.queue(
      organizationId,
      endpoints.map((endpoint) => endpoint.id),
      type,
      data,
    );
    return ids.length;
  }

  /** Queues an event for exactly these endpoints (e.g. a test ping) and returns the delivery ids. */
  async queue(
    organizationId: string,
    endpointIds: string[],
    type: string,
    data: unknown,
  ): Promise<string[]> {
    const now = new Date();
    const payload: WebhookEventPayload = {
      id: `evt_${randomBytes(12).toString('hex')}`,
      type,
      created: Math.floor(now.getTime() / 1000),
      organizationId,
      data: JSON.parse(JSON.stringify(data ?? null)) as unknown,
    };
    const deliveries = await this.prisma.$transaction(
      endpointIds.map((endpointId) =>
        this.prisma.webhookDelivery.create({
          data: {
            endpointId,
            organizationId,
            eventId: payload.id,
            eventType: type,
            payload: payload as unknown as Prisma.InputJsonValue,
            nextAttemptAt: now,
            createdAt: now,
          },
          select: { id: true },
        }),
      ),
    );
    const ids = deliveries.map((delivery) => delivery.id);
    if (this.sendImmediately) {
      setImmediate(() => void this.sendMany(ids));
    }
    return ids;
  }

  /** Sends an already-queued delivery right away (a manual retry). */
  queueExisting(deliveryId: string): Promise<void> {
    if (this.sendImmediately) {
      setImmediate(() => void this.sendMany([deliveryId]));
    }
    return Promise.resolve();
  }

  /** Drops finished deliveries older than the request-log retention. */
  async purge(olderThan: Date): Promise<number> {
    const { count } = await this.prisma.webhookDelivery.deleteMany({
      where: { status: { not: 'PENDING' }, createdAt: { lt: olderThan } },
    });
    return count;
  }

  /** Sends every delivery that is due. Called by the scheduled job (and by tests). */
  async runDue(now = new Date()): Promise<number> {
    const due = await this.prisma.webhookDelivery.findMany({
      where: { status: 'PENDING', nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: 'asc' },
      take: BATCH_SIZE,
      select: { id: true },
    });
    return this.sendMany(
      due.map((delivery) => delivery.id),
      now,
    );
  }

  private async sendMany(ids: string[], now = new Date()): Promise<number> {
    let sent = 0;
    for (const id of ids) {
      try {
        if (await this.attempt(id, now)) sent += 1;
      } catch (error) {
        this.logger.error(`Webhook delivery ${id} failed unexpectedly: ${String(error)}`);
      }
    }
    return sent;
  }

  /**
   * One try at one delivery. Claims it first (moves nextAttemptAt past a lease), so two
   * processes never send the same attempt. False when another process had it.
   */
  async attempt(deliveryId: string, now = new Date()): Promise<boolean> {
    const claimed = await this.prisma.webhookDelivery.updateMany({
      where: { id: deliveryId, status: 'PENDING', nextAttemptAt: { lte: now } },
      data: { nextAttemptAt: new Date(now.getTime() + CLAIM_LEASE_MS) },
    });
    if (claimed.count === 0) return false;
    const delivery = await this.prisma.webhookDelivery.findUniqueOrThrow({
      where: { id: deliveryId },
      include: { endpoint: true },
    });
    const outcome = await this.send(delivery.endpoint, delivery);
    await this.record(delivery, outcome, now);
    return true;
  }

  private async send(
    endpoint: WebhookEndpoint,
    delivery: WebhookDelivery,
  ): Promise<{ ok: boolean; status: number | null; error: string | null }> {
    if (endpoint.disabledAt) {
      return { ok: false, status: null, error: 'Endpoint is disabled.' };
    }
    if (!(await resolvesToPublicAddress(endpoint.url, this.production))) {
      return { ok: false, status: null, error: 'The URL does not resolve to a public address.' };
    }
    const body = JSON.stringify(delivery.payload);
    const timestamp = Math.floor(Date.now() / 1000);
    try {
      const response = await this.fetchFn(endpoint.url, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Zeyoo-Webhooks/1.0',
          [SIGNATURE_HEADER]: signatureHeader(endpoint.secret, timestamp, body),
          'Zeyoo-Event-Id': delivery.eventId,
          'Zeyoo-Event-Type': delivery.eventType,
          'Zeyoo-Delivery-Id': delivery.id,
        },
        body,
      });
      const ok = response.status >= 200 && response.status < 300;
      const text = ok ? null : (await response.text().catch(() => '')).slice(0, MAX_ERROR_CHARS);
      return { ok, status: response.status, error: ok ? null : text || `HTTP ${response.status}` };
    } catch (error) {
      return { ok: false, status: null, error: String(error).slice(0, MAX_ERROR_CHARS) };
    }
  }

  private async record(
    delivery: WebhookDelivery,
    outcome: { ok: boolean; status: number | null; error: string | null },
    now: Date,
  ): Promise<void> {
    const attempts = delivery.attempts + 1;
    if (outcome.ok) {
      await this.prisma.webhookDelivery.update({
        where: { id: delivery.id },
        data: {
          status: 'SUCCEEDED',
          attempts,
          lastAttemptAt: now,
          responseStatus: outcome.status,
          lastError: null,
          nextAttemptAt: null,
          completedAt: now,
        },
      });
      return;
    }
    // A manual retry after the 24 hours is one more try: if it fails, it stays FAILED.
    const retryAt = nextAttemptAt(delivery.createdAt, attempts, now);
    await this.prisma.webhookDelivery.update({
      where: { id: delivery.id },
      data: {
        attempts,
        lastAttemptAt: now,
        responseStatus: outcome.status,
        lastError: outcome.error,
        ...(retryAt
          ? { status: 'PENDING', nextAttemptAt: retryAt }
          : { status: 'FAILED', nextAttemptAt: null, completedAt: now }),
      },
    });
  }
}
