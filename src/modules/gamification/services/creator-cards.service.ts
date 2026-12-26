import { Injectable } from '@nestjs/common';
import { CreatorLevel } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { CreatorProfileService } from '@modules/creators/creators.public';

/** A creator as a leaderboard names them. */
export interface CreatorCard {
  userId: string;
  displayName: string;
  username: string;
  avatarUrl: string | null;
  level: CreatorLevel;
}

@Injectable()
export class CreatorCardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly profiles: CreatorProfileService,
  ) {}

  async cards(userIds: string[]): Promise<Map<string, CreatorCard>> {
    const [summaries, standings] = await Promise.all([
      this.profiles.summariesByUserIds(userIds),
      this.prisma.creatorStanding.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, level: true },
      }),
    ]);
    const levels = new Map(standings.map((standing) => [standing.userId, standing.level]));
    return new Map(
      [...summaries].map(([userId, { displayName, username, avatarUrl }]) => [
        userId,
        { userId, displayName, username, avatarUrl, level: levels.get(userId) ?? 'STARTER' },
      ]),
    );
  }

  /** Creators kept off every board: an open HIGH fraud case is waiting to be settled. */
  async hiddenCreatorIds(): Promise<Set<string>> {
    const cases = await this.prisma.fraudCase.findMany({
      where: { status: 'OPEN', level: 'HIGH' },
      select: { creatorUserId: true },
    });
    return new Set(cases.map((fraudCase) => fraudCase.creatorUserId));
  }
}
