import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { IntervalJobs } from '@platform/scheduling';
import { IdempotencyService } from './idempotency.service';
import { RateLimiterService } from './rate-limiter.service';
import { REQUEST_LOG_RETENTION_DAYS, RequestLogService } from './request-log.service';
import { WebhookDispatcherService } from './webhook-dispatcher.service';

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Retries due webhook deliveries, and clears expired Open API records. */
@Injectable()
export class OpenApiScheduler implements OnModuleInit {
  private readonly logger = new Logger(OpenApiScheduler.name);

  constructor(
    private readonly jobs: IntervalJobs,
    private readonly dispatcher: WebhookDispatcherService,
    private readonly idempotency: IdempotencyService,
    private readonly limiter: RateLimiterService,
    private readonly requestLog: RequestLogService,
  ) {}

  onModuleInit(): void {
    // The job's lease lets one process run it per interval; each delivery is also claimed.
    this.jobs.register('public-api.webhook-deliveries', 30 * 1000, () => this.dispatcher.runDue());
    this.jobs.register('public-api.cleanup', 60 * MINUTE_MS, () => this.cleanup());
  }

  async cleanup(now = new Date()): Promise<void> {
    const [logs, keys, windows, deliveries] = await Promise.all([
      this.requestLog.purge(now),
      this.idempotency.purge(now),
      this.limiter.purge(now),
      this.dispatcher.purge(new Date(now.getTime() - REQUEST_LOG_RETENTION_DAYS * DAY_MS)),
    ]);
    if (logs + keys + windows + deliveries > 0) {
      this.logger.log(
        `Cleared ${logs} request logs, ${keys} idempotency keys, ${windows} rate windows, ${deliveries} deliveries.`,
      );
    }
  }
}
