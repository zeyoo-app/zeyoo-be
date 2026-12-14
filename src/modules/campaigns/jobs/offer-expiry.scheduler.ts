import { Injectable, OnModuleInit } from '@nestjs/common';
import { IntervalJobs } from '@platform/scheduling';
import { OutreachService } from '../services/outreach.service';

const EVERY_FIFTEEN_MINUTES_MS = 15 * 60_000;

/**
 * Lapses outreach offers left unanswered for 5 days and tells both sides. Reads also
 * expire offers on the spot, so this only keeps notifications timely.
 */
@Injectable()
export class OfferExpiryScheduler implements OnModuleInit {
  constructor(
    private readonly outreach: OutreachService,
    private readonly jobs: IntervalJobs,
  ) {}

  onModuleInit(): void {
    this.jobs.register('campaigns.offer-expiry', EVERY_FIFTEEN_MINUTES_MS, () =>
      this.outreach.expireDue(),
    );
  }
}
