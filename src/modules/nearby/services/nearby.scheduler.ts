import { Injectable, OnModuleInit } from '@nestjs/common';
import { IntervalJobs } from '@platform/scheduling';
import { NearbyService } from './nearby.service';

const HOUR_MS = 60 * 60 * 1000;

/** Sends the grouped "new campaign near you" alerts; each creator gets at most one a day. */
@Injectable()
export class NearbyScheduler implements OnModuleInit {
  constructor(
    private readonly jobs: IntervalJobs,
    private readonly nearby: NearbyService,
  ) {}

  onModuleInit(): void {
    this.jobs.register('nearby.alerts', HOUR_MS, () => this.nearby.sendAlerts());
  }
}
