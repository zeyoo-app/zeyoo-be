import { Injectable, OnModuleInit } from '@nestjs/common';
import { IntervalJobs } from '@platform/scheduling';
import { ParticipationService } from './participation.service';
import { VoucherService } from './voucher.service';

const MINUTE_MS = 60_000;

/** Perks' recurring work; each job runs once per interval across all processes. */
@Injectable()
export class PerksScheduler implements OnModuleInit {
  constructor(
    private readonly jobs: IntervalJobs,
    private readonly participations: ParticipationService,
    private readonly vouchers: VoucherService,
  ) {}

  onModuleInit(): void {
    // Missed 7-day / 3-day deadlines give their spot back within a minute.
    this.jobs.register('perks.release-overdue', MINUTE_MS, () =>
      this.participations.releaseOverdue(),
    );
    this.jobs.register('perks.deadline-reminders', 15 * MINUTE_MS, () =>
      this.participations.remindDeadlines(),
    );
    // Picks up views recorded by the view sync or a company's manual sync.
    this.jobs.register('perks.settle-awaiting-views', 30 * MINUTE_MS, () =>
      this.participations.settleAwaitingViews(),
    );
    this.jobs.register('perks.expire-vouchers', 15 * MINUTE_MS, () =>
      this.vouchers.expireOverdue(),
    );
    this.jobs.register('perks.voucher-reminders', 60 * MINUTE_MS, () =>
      this.vouchers.remindExpiring(),
    );
  }
}
