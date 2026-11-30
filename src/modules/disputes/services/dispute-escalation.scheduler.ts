import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { IntervalJobs } from '@platform/scheduling';
import { DisputeService } from './dispute.service';

const HOUR_MS = 60 * 60 * 1_000;

/** Hourly: escalates disputes support has left unanswered past their response time. */
@Injectable()
export class DisputeEscalationScheduler implements OnModuleInit {
  private readonly logger = new Logger(DisputeEscalationScheduler.name);

  constructor(
    private readonly disputes: DisputeService,
    private readonly jobs: IntervalJobs,
  ) {}

  onModuleInit(): void {
    this.jobs.register('disputes.escalate-overdue', HOUR_MS, () => this.runOnce());
  }

  async runOnce(): Promise<void> {
    try {
      const escalated = await this.disputes.escalateOverdue();
      if (escalated > 0) {
        this.logger.log(`Escalated ${escalated} overdue dispute(s).`);
      }
    } catch (error) {
      this.logger.error(`Dispute escalation pass failed: ${String(error)}`);
    }
  }
}
