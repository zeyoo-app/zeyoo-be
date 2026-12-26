import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WebhookDeliveryStatus, WebhookEndpoint } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';
import { apiErrors } from '../errors';
import { ALL_WEBHOOK_EVENTS, PING_EVENT, WebhookEvent } from '../scopes';
import { WebhookDispatcherService } from './webhook-dispatcher.service';
import { urlProblem } from '@platform/http/public-url';

const MAX_ENDPOINTS = 10;
const MAX_PAGE_SIZE = 100;

/** An endpoint as listed: the signing secret is only returned when created or rotated. */
export type PublicWebhookEndpoint = Omit<WebhookEndpoint, 'secret'>;

export interface WebhookEndpointWithSecret extends PublicWebhookEndpoint {
  /** whsec_...: shown once; use it to verify the Zeyoo-Signature header. */
  secret: string;
}

export interface WebhookDeliveryRow {
  id: string;
  endpointId: string;
  eventId: string;
  eventType: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  responseStatus: number | null;
  lastError: string | null;
  nextAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  createdAt: Date;
  completedAt: Date | null;
  payload: unknown;
}

export interface WebhookEndpointInput {
  url: string;
  description?: string | null;
  events: string[];
}

export interface WebhookEndpointChange {
  url?: string;
  description?: string | null;
  events?: string[];
  enabled?: boolean;
}

const PUBLIC_ENDPOINT = {
  id: true,
  organizationId: true,
  url: true,
  description: true,
  events: true,
  disabledAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

function newSecret(): string {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}

/**
 * An organization's webhook endpoints and their delivery log. Access is checked by the
 * caller: the web controllers require an owner, the Open API the webhooks:manage scope.
 */
@Injectable()
export class WebhooksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly dispatcher: WebhookDispatcherService,
  ) {}

  list(organizationId: string): Promise<PublicWebhookEndpoint[]> {
    return this.prisma.webhookEndpoint.findMany({
      where: { organizationId },
      select: PUBLIC_ENDPOINT,
      orderBy: { createdAt: 'desc' },
    });
  }

  async create(
    organizationId: string,
    input: WebhookEndpointInput,
  ): Promise<WebhookEndpointWithSecret> {
    this.assertUrl(input.url);
    const events = this.validEvents(input.events);
    const count = await this.prisma.webhookEndpoint.count({ where: { organizationId } });
    if (count >= MAX_ENDPOINTS) {
      throw new ConflictException(
        `An organization can have at most ${MAX_ENDPOINTS} webhook endpoints.`,
      );
    }
    const secret = newSecret();
    const endpoint = await this.prisma.webhookEndpoint.create({
      data: {
        organizationId,
        url: input.url,
        description: input.description ?? null,
        events,
        secret,
      },
      select: PUBLIC_ENDPOINT,
    });
    return { ...endpoint, secret };
  }

  async update(
    organizationId: string,
    endpointId: string,
    change: WebhookEndpointChange,
  ): Promise<PublicWebhookEndpoint> {
    await this.require(organizationId, endpointId);
    if (change.url !== undefined) this.assertUrl(change.url);
    return this.prisma.webhookEndpoint.update({
      where: { id: endpointId },
      data: {
        ...(change.url !== undefined ? { url: change.url } : {}),
        ...(change.description !== undefined ? { description: change.description } : {}),
        ...(change.events !== undefined ? { events: this.validEvents(change.events) } : {}),
        ...(change.enabled !== undefined ? { disabledAt: change.enabled ? null : new Date() } : {}),
      },
      select: PUBLIC_ENDPOINT,
    });
  }

  async rotateSecret(
    organizationId: string,
    endpointId: string,
  ): Promise<WebhookEndpointWithSecret> {
    await this.require(organizationId, endpointId);
    const secret = newSecret();
    const endpoint = await this.prisma.webhookEndpoint.update({
      where: { id: endpointId },
      data: { secret },
      select: PUBLIC_ENDPOINT,
    });
    return { ...endpoint, secret };
  }

  async remove(organizationId: string, endpointId: string): Promise<void> {
    await this.require(organizationId, endpointId);
    await this.prisma.webhookEndpoint.delete({ where: { id: endpointId } });
  }

  /** Queues a signed "ping" event to one endpoint, so the brand can test its receiver. */
  async sendTest(organizationId: string, endpointId: string): Promise<{ deliveryId: string }> {
    const endpoint = await this.require(organizationId, endpointId);
    if (endpoint.disabledAt) {
      throw new ConflictException('Turn the endpoint on before sending a test event.');
    }
    const [deliveryId] = await this.dispatcher.queue(organizationId, [endpointId], PING_EVENT, {
      message: 'This is a test event from Zeyoo.',
    });
    return { deliveryId };
  }

  async deliveries(
    organizationId: string,
    query: {
      endpointId?: string;
      status?: WebhookDeliveryStatus;
      page?: number;
      pageSize?: number;
    },
  ): Promise<{ items: WebhookDeliveryRow[]; total: number; page: number; pageSize: number }> {
    if (query.endpointId) await this.require(organizationId, query.endpointId);
    const pageSize = Math.min(Math.max(query.pageSize ?? 25, 1), MAX_PAGE_SIZE);
    const page = Math.max(query.page ?? 1, 1);
    const where = {
      organizationId,
      ...(query.endpointId ? { endpointId: query.endpointId } : {}),
      ...(query.status ? { status: query.status } : {}),
    };
    const [items, total] = await Promise.all([
      this.prisma.webhookDelivery.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          endpointId: true,
          eventId: true,
          eventType: true,
          status: true,
          attempts: true,
          responseStatus: true,
          lastError: true,
          nextAttemptAt: true,
          lastAttemptAt: true,
          createdAt: true,
          completedAt: true,
          payload: true,
        },
      }),
      this.prisma.webhookDelivery.count({ where }),
    ]);
    return { items, total, page, pageSize };
  }

  /** Sends a failed delivery once more, now. */
  async retry(organizationId: string, deliveryId: string): Promise<{ id: string }> {
    const delivery = await this.prisma.webhookDelivery.findFirst({
      where: { id: deliveryId, organizationId },
    });
    if (!delivery) throw apiErrors.notFound('Delivery');
    if (delivery.status !== 'FAILED') {
      throw new ConflictException('Only a failed delivery can be retried.');
    }
    await this.prisma.webhookDelivery.update({
      where: { id: deliveryId },
      data: { status: 'PENDING', nextAttemptAt: new Date(), completedAt: null },
    });
    await this.dispatcher.queueExisting(deliveryId);
    return { id: deliveryId };
  }

  private async require(organizationId: string, endpointId: string): Promise<WebhookEndpoint> {
    const endpoint = await this.prisma.webhookEndpoint.findFirst({
      where: { id: endpointId, organizationId },
    });
    if (!endpoint) throw apiErrors.notFound('Webhook endpoint');
    return endpoint;
  }

  private assertUrl(url: string): void {
    const problem = urlProblem(url, this.config.get('NODE_ENV', { infer: true }) === 'production');
    if (problem) throw new BadRequestException(problem);
  }

  private validEvents(events: string[]): WebhookEvent[] {
    const unique = [...new Set(events)];
    const unknown = unique.filter((event) => !(ALL_WEBHOOK_EVENTS as string[]).includes(event));
    if (unknown.length > 0) {
      throw new BadRequestException(`Unknown event(s): ${unknown.join(', ')}.`);
    }
    if (unique.length === 0) throw new BadRequestException('Choose at least one event.');
    return unique as WebhookEvent[];
  }
}
