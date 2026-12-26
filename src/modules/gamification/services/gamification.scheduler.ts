import { Injectable, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '@platform/database/prisma.service';
import { IntervalJobs } from '@platform/scheduling';
import { ChallengeService } from './challenge.service';
import { LeaderboardService } from './leaderboard.service';
import { ScoringService } from './scoring.service';

const HOUR_MS = 60 * 60 * 1000;
/** Looks back over a few runs, so a missed or failed hour is caught up. */
const LOOK_BACK_MS = 6 * HOUR_MS;

/** The hourly pass: score new work, move challenges on, then rank the boards. */
@Injectable()
export class GamificationScheduler implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: IntervalJobs,
    private readonly scoring: ScoringService,
    private readonly challenges: ChallengeService,
    private readonly leaderboards: LeaderboardService,
  ) {}

  onModuleInit(): void {
    this.jobs.register('gamification.hourly', HOUR_MS, () => this.runOnce());
  }

  async runOnce(now = new Date()): Promise<void> {
    await this.scoring.syncChanged(await this.scoreSince(), now);
    await this.challenges.advance(now);
    await this.leaderboards.refresh(now);
  }

  /** Null = everyone: the first run, and after staff add a badge people may already deserve. */
  private async scoreSince(): Promise<Date | null> {
    const boards = await this.prisma.leaderboardSnapshot.aggregate({ _max: { takenAt: true } });
    const lastRun = boards._max.takenAt;
    if (!lastRun) return null;
    const newBadges = await this.prisma.badge.count({
      where: { rule: { not: 'MANUAL' }, updatedAt: { gte: lastRun } },
    });
    return newBadges > 0 ? null : new Date(lastRun.getTime() - LOOK_BACK_MS);
  }
}
