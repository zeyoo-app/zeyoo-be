import { Injectable, OnModuleInit } from '@nestjs/common';
import { IntervalJobs } from '@platform/scheduling';
import { ClipService } from './clip.service';

const HOUR_MS = 60 * 60 * 1000;

/** Deletes clips nobody submitted within 30 days. */
@Injectable()
export class ClippingScheduler implements OnModuleInit {
  constructor(
    private readonly clips: ClipService,
    private readonly jobs: IntervalJobs,
  ) {}

  onModuleInit(): void {
    this.jobs.register('clipping.retention', HOUR_MS, () => this.clips.removeExpired());
  }
}
