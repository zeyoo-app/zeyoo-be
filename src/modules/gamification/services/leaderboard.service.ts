import { Injectable } from '@nestjs/common';
import { LeaderboardPeriod } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { DAY_MS, periodWindow, PeriodWindow, previousWindow } from '../domain/periods';
import { rankScores, Scored } from '../domain/ranking';
import { CreatorCard, CreatorCardsService } from './creator-cards.service';

export const BOARD_SIZE = 50;
const KEEP_BOARDS_MS = 180 * DAY_MS;
/** Last period's boards still move while late reversals come in. */
const SETTLE_MS = 3 * DAY_MS;
const INSERT_BATCH = 1_000;

export interface BoardRow extends CreatorCard {
  rank: number;
  score: number;
  isYou: boolean;
}

export interface LeaderboardView {
  period: LeaderboardPeriod;
  periodStart: Date;
  /** Exclusive. */
  periodEnd: Date;
  country: string | null;
  categoryId: string | null;
  /** When the ranks were last worked out (hourly); null before the first time. */
  refreshedAt: Date | null;
  totalCreators: number;
  /** The top 50. */
  rows: BoardRow[];
  /** The viewer's own place, also when it is outside the top 50; null without XP. */
  you: { rank: number; score: number } | null;
}

export interface BoardFilter {
  country?: string;
  categoryId?: string;
}

export function boardKey({ country, categoryId }: BoardFilter): string {
  const parts = [
    ...(country ? [`country:${country}`] : []),
    ...(categoryId ? [`category:${categoryId}`] : []),
  ];
  return parts.join('|') || 'all';
}

/** Weekly and monthly XP boards, overall and by country and category. */
@Injectable()
export class LeaderboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cards: CreatorCardsService,
  ) {}

  async get(
    viewerId: string,
    period: LeaderboardPeriod,
    filter: BoardFilter,
    now = new Date(),
  ): Promise<LeaderboardView> {
    const window = periodWindow(period, now);
    const where = { period, periodStart: window.start, board: boardKey(filter) };
    const [top, own, totalCreators] = await Promise.all([
      this.prisma.leaderboardSnapshot.findMany({
        where,
        orderBy: { rank: 'asc' },
        take: BOARD_SIZE,
      }),
      this.prisma.leaderboardSnapshot.findUnique({
        where: { period_periodStart_board_userId: { ...where, userId: viewerId } },
      }),
      this.prisma.leaderboardSnapshot.count({ where }),
    ]);
    const cards = await this.cards.cards(top.map((row) => row.userId));
    return {
      period,
      periodStart: window.start,
      periodEnd: window.end,
      country: filter.country ?? null,
      categoryId: filter.categoryId ?? null,
      refreshedAt: top[0]?.takenAt ?? null,
      totalCreators,
      rows: top.flatMap((row) => {
        const card = cards.get(row.userId);
        return card
          ? [{ ...card, rank: row.rank, score: row.score, isYou: row.userId === viewerId }]
          : [];
      }),
      you: own ? { rank: own.rank, score: own.score } : null,
    };
  }

  /** Rewrites this week's and month's boards, and the last ones while they still settle. */
  async refresh(now = new Date()): Promise<void> {
    for (const period of ['WEEKLY', 'MONTHLY'] as const) {
      const current = periodWindow(period, now);
      if (now.getTime() - current.start.getTime() < SETTLE_MS) {
        await this.rewrite(period, previousWindow(period, now), now);
      }
      await this.rewrite(period, current, now);
    }
    await this.prisma.leaderboardSnapshot.deleteMany({
      where: { periodStart: { lt: new Date(now.getTime() - KEEP_BOARDS_MS) } },
    });
  }

  private async rewrite(
    period: LeaderboardPeriod,
    window: PeriodWindow,
    takenAt: Date,
  ): Promise<void> {
    const boards = await this.scoreBoards(window);
    const rows = [...boards].flatMap(([board, scores]) =>
      rankScores([...scores.values()].filter((entry) => entry.score > 0)).map((entry) => ({
        ...entry,
        period,
        periodStart: window.start,
        board,
        takenAt,
      })),
    );
    await this.prisma.$transaction(
      async (tx) => {
        await tx.leaderboardSnapshot.deleteMany({ where: { period, periodStart: window.start } });
        for (let at = 0; at < rows.length; at += INSERT_BATCH) {
          await tx.leaderboardSnapshot.createMany({ data: rows.slice(at, at + INSERT_BATCH) });
        }
      },
      { timeout: 60_000 },
    );
  }

  private async scoreBoards(window: PeriodWindow): Promise<Map<string, Map<string, Scored>>> {
    // Challenge prizes are left out: a board ranks work, not winnings.
    const totals = await this.prisma.xpEvent.groupBy({
      by: ['userId', 'categoryId'],
      where: {
        earnedAt: { gte: window.start, lt: window.end },
        source: { not: 'CHALLENGE_PRIZE' },
      },
      _sum: { points: true },
      _max: { earnedAt: true },
    });
    const [hidden, profiles] = await Promise.all([
      this.cards.hiddenCreatorIds(),
      this.prisma.creatorProfile.findMany({
        where: { userId: { in: [...new Set(totals.map((row) => row.userId))] } },
        select: { userId: true, country: true },
      }),
    ]);
    const countries = new Map(profiles.map((profile) => [profile.userId, profile.country]));
    const boards = new Map<string, Map<string, Scored>>();
    const add = (board: string, userId: string, points: number, at: Date): void => {
      const scores = boards.get(board) ?? new Map<string, Scored>();
      const current = scores.get(userId);
      scores.set(userId, {
        userId,
        score: (current?.score ?? 0) + points,
        reachedAt: current && current.reachedAt > at ? current.reachedAt : at,
      });
      boards.set(board, scores);
    };
    for (const row of totals) {
      const { userId } = row;
      if (hidden.has(userId) || !countries.has(userId)) continue;
      const points = row._sum.points ?? 0;
      const at = row._max.earnedAt ?? window.start;
      const country = countries.get(userId) ?? undefined;
      const categoryId = row.categoryId ?? undefined;
      add(boardKey({}), userId, points, at);
      if (country) add(boardKey({ country }), userId, points, at);
      if (categoryId) add(boardKey({ categoryId }), userId, points, at);
      if (country && categoryId) add(boardKey({ country, categoryId }), userId, points, at);
    }
    return boards;
  }
}
