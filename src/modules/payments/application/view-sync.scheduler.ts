import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';
import { IntervalJobs } from '@platform/scheduling';
import { ViewTrackingService } from './view-tracking.service';

const MINUTES_TO_MS = 60_000;

/**
 * Periodically re-reads views for every live campaign so brands see current numbers
 * without pressing sync. It only records views; nobody is paid until the brand
 * approves or pays. Runs once per interval across all processes; disabled when the
 * interval is 0 and in tests.
 */
@Injectable()
export class ViewSyncScheduler implements OnModuleInit {
  constructor(
    private readonly tracking: ViewTrackingService,
    private readonly jobs: IntervalJobs,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit(): void {
    const intervalMinutes = this.config.get('VIEW_SYNC_INTERVAL_MINUTES', { infer: true });
    this.jobs.register('payments.view-sync', intervalMinutes * MINUTES_TO_MS, () => this.runOnce());
  }

  runOnce(): Promise<void> {
    return this.tracking.refreshAllLiveCampaigns();
  }
}
