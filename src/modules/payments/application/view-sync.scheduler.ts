import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';
import { IntervalJobs } from '@platform/scheduling';
import { EarningsSettlementService } from './earnings-settlement.service';
import { ViewTrackingService } from './view-tracking.service';

const MINUTES_TO_MS = 60_000;

/**
 * Ticks through the read cadence: each run reads only the posts whose next read is due
 * (hourly for 48 hours, every 6 hours to day 14, then daily) and freezes posts that
 * reached 30 days. It only records views; nobody is paid until the brand approves or
 * pays, except on Clipping campaigns, whose approved clips are paid as views come in. The
 * interval is how often it checks, so keep it at an hour or less for hourly reads. Runs
 * once per interval across all processes; disabled when 0 and in tests.
 */
@Injectable()
export class ViewSyncScheduler implements OnModuleInit {
  constructor(
    private readonly tracking: ViewTrackingService,
    private readonly settlement: EarningsSettlementService,
    private readonly jobs: IntervalJobs,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit(): void {
    const intervalMinutes = this.config.get('VIEW_SYNC_INTERVAL_MINUTES', { infer: true });
    this.jobs.register('payments.view-sync', intervalMinutes * MINUTES_TO_MS, () => this.runOnce());
  }

  async runOnce(): Promise<void> {
    await this.tracking.refreshAllLiveCampaigns();
    await this.settlement.settleClipProgrammes();
  }
}
