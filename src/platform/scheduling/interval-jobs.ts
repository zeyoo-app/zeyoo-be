import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';

// A process may tick a little early compared with the one that ran last; accept a
// claim once 90% of the interval has passed so jitter never skips a whole interval.
const CLAIM_SLACK = 0.9;

interface RegisteredJob {
  timer: NodeJS.Timeout;
  running: boolean;
}

/**
 * Recurring background jobs that run once per interval however many processes are up.
 * Every API and worker process ticks; a tick runs the job only if it moves the job's
 * lease row (platform_scheduled_job_leases) forward, which one process at a time can
 * do. Needs nothing beyond Postgres. Jobs should still be idempotent: a crash mid-run
 * simply waits for the next interval. Disabled in tests.
 */
@Injectable()
export class IntervalJobs implements OnModuleDestroy {
  private readonly logger = new Logger(IntervalJobs.name);
  private readonly jobs = new Map<string, RegisteredJob>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  register(name: string, intervalMs: number, run: () => Promise<unknown>): void {
    if (this.config.get('NODE_ENV', { infer: true }) === 'test' || intervalMs <= 0) {
      return;
    }
    if (this.jobs.has(name)) {
      throw new Error(`Job "${name}" is already registered.`);
    }
    const job: RegisteredJob = {
      running: false,
      timer: setInterval(() => void this.tick(name, intervalMs, run, job), intervalMs),
    };
    job.timer.unref();
    this.jobs.set(name, job);
  }

  onModuleDestroy(): void {
    for (const job of this.jobs.values()) {
      clearInterval(job.timer);
    }
  }

  /** Claims this interval's run of the job; false when another process already has it. */
  async claim(name: string, intervalMs: number): Promise<boolean> {
    const minGapMs = Math.floor(intervalMs * CLAIM_SLACK);
    const claimed = await this.prisma.$queryRaw<{ name: string }[]>`
      INSERT INTO "platform_scheduled_job_leases" ("name", "lastRunAt")
      VALUES (${name}, now() AT TIME ZONE 'UTC')
      ON CONFLICT ("name") DO UPDATE SET "lastRunAt" = now() AT TIME ZONE 'UTC'
      WHERE "platform_scheduled_job_leases"."lastRunAt"
        <= (now() AT TIME ZONE 'UTC') - make_interval(secs => ${minGapMs / 1000})
      RETURNING "name"`;
    return claimed.length === 1;
  }

  private async tick(
    name: string,
    intervalMs: number,
    run: () => Promise<unknown>,
    job: RegisteredJob,
  ): Promise<void> {
    // A slow run in this process never overlaps itself.
    if (job.running) return;
    job.running = true;
    try {
      if (await this.claim(name, intervalMs)) {
        await run();
      }
    } catch (error) {
      this.logger.error(`Job "${name}" failed: ${String(error)}`);
    } finally {
      job.running = false;
    }
  }
}
