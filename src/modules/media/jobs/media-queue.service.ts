import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MediaJob, MediaJobKind } from '@prisma/client';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';
import { UnreadableVideoError } from '../processing/ffmpeg';

/** A failure trying again cannot fix, with a message fit for the person waiting. */
export class PermanentJobError extends Error {}

export interface MediaJobHandler {
  run(subjectId: string): Promise<void>;
  /** The job will not be tried again; `message` is safe to show. */
  onFailed?(subjectId: string, message: string): Promise<void>;
}

const POLL_MS = 2_000;
const HEARTBEAT_MS = 60_000;
/** A job whose worker has not been heard from for this long is taken over. */
const ABANDONED_MINUTES = 5;
const MAX_ATTEMPTS = 3;
const RETRY_MINUTES = [1, 5];
const GENERIC_FAILURE = 'Something went wrong while working on this video. Try again.';

/**
 * The video work queue, kept in Postgres. Anything may add a job; only a worker process runs
 * them (`start:worker`, or MEDIA_WORKER=on), so rendering never slows the API servers.
 */
@Injectable()
export class MediaQueue implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MediaQueue.name);
  private readonly handlers = new Map<MediaJobKind, MediaJobHandler>();
  private timer: NodeJS.Timeout | null = null;
  private running = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.get('NODE_ENV', { infer: true }) === 'test') return;
    const setting = this.config.get('MEDIA_WORKER', { infer: true });
    if (setting === 'off' || (setting === 'auto' && process.env.ZEYOO_PROCESS !== 'worker')) return;
    const slots = this.config.get('MEDIA_WORKER_CONCURRENCY', { infer: true });
    this.timer = setInterval(() => void this.fill(slots), POLL_MS);
    this.logger.log(`Running video jobs, ${slots} at a time`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  register(kind: MediaJobKind, handler: MediaJobHandler): void {
    this.handlers.set(kind, handler);
  }

  /** Adds a job, unless the same one is already waiting. */
  async add(kind: MediaJobKind, subjectId: string): Promise<void> {
    const waiting = await this.prisma.mediaJob.count({
      where: { kind, subjectId, status: 'QUEUED' },
    });
    if (waiting === 0) await this.prisma.mediaJob.create({ data: { kind, subjectId } });
  }

  /** Runs everything due now, one by one. For tests and one-off maintenance. */
  async drain(): Promise<void> {
    for (let job = await this.claim(); job; job = await this.claim()) await this.run(job);
  }

  private async fill(slots: number): Promise<void> {
    while (this.running < slots) {
      this.running += 1;
      let job: MediaJob | null = null;
      try {
        job = await this.claim();
      } catch (error) {
        this.logger.error(`Could not take a video job: ${String(error)}`);
      }
      if (!job) {
        this.running -= 1;
        return;
      }
      void this.run(job).finally(() => {
        this.running -= 1;
      });
    }
  }

  private async claim(): Promise<MediaJob | null> {
    const [job] = await this.prisma.$queryRaw<MediaJob[]>`
      UPDATE "media_jobs" SET
        "status" = 'RUNNING', "attempts" = "attempts" + 1,
        "lockedAt" = now() AT TIME ZONE 'UTC', "updatedAt" = now() AT TIME ZONE 'UTC'
      WHERE "id" = (
        SELECT "id" FROM "media_jobs"
        WHERE ("status" = 'QUEUED' AND "runAfter" <= now() AT TIME ZONE 'UTC')
          OR ("status" = 'RUNNING' AND "lockedAt"
            < (now() AT TIME ZONE 'UTC') - make_interval(mins => ${ABANDONED_MINUTES}::int))
        ORDER BY "createdAt"
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      RETURNING *`;
    return job ?? null;
  }

  private async run(job: MediaJob): Promise<void> {
    const handler = this.handlers.get(job.kind);
    const heartbeat = setInterval(() => {
      this.prisma.mediaJob
        .update({ where: { id: job.id }, data: { lockedAt: new Date() } })
        .catch((error: unknown) => this.logger.warn(`Job ${job.id}: ${String(error)}`));
    }, HEARTBEAT_MS);
    try {
      if (!handler) throw new PermanentJobError(`Nothing handles ${job.kind}.`);
      // A job that keeps taking its worker down with it stops here.
      if (job.attempts > MAX_ATTEMPTS) throw new PermanentJobError(GENERIC_FAILURE);
      await handler.run(job.subjectId);
      await this.prisma.mediaJob.update({
        where: { id: job.id },
        data: { status: 'DONE', error: null },
      });
    } catch (error) {
      await this.settleFailure(job, handler, error as Error);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async settleFailure(
    job: MediaJob,
    handler: MediaJobHandler | undefined,
    error: Error,
  ): Promise<void> {
    this.logger.warn(`${job.kind} ${job.subjectId}, attempt ${job.attempts}: ${error.message}`);
    const permanent = error instanceof PermanentJobError || error instanceof UnreadableVideoError;
    const final = permanent || job.attempts >= MAX_ATTEMPTS;
    const wait = RETRY_MINUTES[job.attempts - 1] ?? 0;
    await this.prisma.mediaJob.update({
      where: { id: job.id },
      data: {
        status: final ? 'FAILED' : 'QUEUED',
        error: error.message.slice(0, 1_000),
        runAfter: new Date(Date.now() + wait * 60_000),
      },
    });
    if (!final) return;
    try {
      await handler?.onFailed?.(job.subjectId, permanent ? error.message : GENERIC_FAILURE);
    } catch (failure) {
      this.logger.error(`After ${job.kind} ${job.subjectId} failed: ${String(failure)}`);
    }
  }
}
