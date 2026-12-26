import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Badge, BadgeRule, CreatorLevel, CreatorStanding, XpSource } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '@platform/database/prisma.service';
import { LEVELS, nextLevel } from '../domain/levels';
import { CreateBadgeDto, UpdateBadgeDto } from '../dto/gamification.dto';
import { BadgeView, toBadgeView } from './challenge.service';
import { CreatorCard, CreatorCardsService } from './creator-cards.service';
import { ScoringService } from './scoring.service';

const RECENT_EVENTS = 20;

export interface EarnedBadge extends BadgeView {
  awardedAt: Date;
}

export interface BadgeProgress extends BadgeView {
  rule: BadgeRule;
  threshold: number;
  /** Null until earned. */
  awardedAt: Date | null;
}

export interface XpEntry {
  source: XpSource;
  points: number;
  campaignId: string | null;
  campaignTitle: string | null;
  earnedAt: Date;
}

export interface ProgressView {
  xp: number;
  level: CreatorLevel;
  levels: { level: CreatorLevel; xp: number }[];
  /** Null at Icon. */
  nextLevel: { level: CreatorLevel; xp: number; xpToGo: number } | null;
  /** Consecutive weeks with an approved post. */
  streakWeeks: number;
  badges: BadgeProgress[];
  recent: XpEntry[];
  /** Zeyoo's creator programme, open to Icon creators. */
  program: { invitedAt: Date | null; joinedAt: Date | null };
}

/** What brands see on a creator's profile. */
export interface AchievementsView {
  level: CreatorLevel;
  badges: EarnedBadge[];
}

export interface AdminBadgeView extends BadgeView {
  rule: BadgeRule;
  threshold: number;
  active: boolean;
  awardedCount: number;
}

export interface AdminCreatorXpView {
  xp: number;
  level: CreatorLevel;
  streakWeeks: number;
  badges: EarnedBadge[];
  events: (XpEntry & { id: string; referenceId: string; recordedAt: Date })[];
}

export interface ProgramMember extends CreatorCard {
  xp: number;
  invitedAt: Date;
  joinedAt: Date | null;
}

@Injectable()
export class AchievementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scoring: ScoringService,
    private readonly cards: CreatorCardsService,
  ) {}

  /** A creator's own progress, brought up to date as they look at it. */
  async progress(userId: string): Promise<ProgressView> {
    const standing = await this.scoring.sync(userId);
    const [badges, awards, events] = await Promise.all([
      this.prisma.badge.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.creatorBadge.findMany({ where: { userId } }),
      this.xpEntries(userId, RECENT_EVENTS),
    ]);
    const awardedAt = new Map(awards.map((award) => [award.badgeId, award.awardedAt]));
    const next = nextLevel(standing.level);
    return {
      xp: standing.xp,
      level: standing.level,
      levels: LEVELS.map(({ level, xp }) => ({ level, xp })),
      nextLevel: next ? { ...next, xpToGo: next.xp - standing.xp } : null,
      streakWeeks: standing.streakWeeks,
      // A badge only staff can give is shown once the creator has it.
      badges: badges
        .filter((badge) => awardedAt.has(badge.id) || (badge.active && badge.rule !== 'MANUAL'))
        .map((badge) => ({
          ...toBadgeView(badge),
          rule: badge.rule,
          threshold: badge.threshold,
          awardedAt: awardedAt.get(badge.id) ?? null,
        })),
      recent: events.map(({ source, points, campaignId, campaignTitle, earnedAt }) => ({
        source,
        points,
        campaignId,
        campaignTitle,
        earnedAt,
      })),
      program: programOf(standing),
    };
  }

  async replyToProgram(userId: string, join: boolean): Promise<ProgressView> {
    const changed = await this.prisma.creatorStanding.updateMany({
      where: { userId, programInvitedAt: { not: null } },
      data: { programJoinedAt: join ? new Date() : null },
    });
    if (changed.count === 0) {
      throw new ConflictException('The creator programme opens at the Icon level.');
    }
    return this.progress(userId);
  }

  async achievementsOf(creatorUserId: string): Promise<AchievementsView> {
    const [standing, badges] = await Promise.all([
      this.prisma.creatorStanding.findUnique({ where: { userId: creatorUserId } }),
      this.earnedBadges(creatorUserId),
    ]);
    return { level: standing?.level ?? 'STARTER', badges };
  }

  /** Erases a deleted account's points, badges and places on boards. */
  async deleteAllFor(userId: string): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.xpEvent.deleteMany({ where: { userId } }),
      this.prisma.creatorStanding.deleteMany({ where: { userId } }),
      this.prisma.creatorBadge.deleteMany({ where: { userId } }),
      this.prisma.leaderboardSnapshot.deleteMany({ where: { userId } }),
      this.prisma.challengeEntry.deleteMany({ where: { userId } }),
    ]);
  }

  // --- Staff -----------------------------------------------------------------------

  async listBadges(): Promise<AdminBadgeView[]> {
    const badges = await this.prisma.badge.findMany({
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      include: { _count: { select: { awards: true } } },
    });
    return badges.map((badge) => ({
      ...toBadgeView(badge),
      rule: badge.rule,
      threshold: badge.threshold,
      active: badge.active,
      awardedCount: badge._count.awards,
    }));
  }

  /** Creators who already qualify get a new automatic badge on the next hourly pass. */
  async createBadge(dto: CreateBadgeDto): Promise<BadgeView> {
    const badge = await this.prisma.badge.create({
      data: { ...dto, key: `staff_${randomUUID().slice(0, 8)}` },
    });
    return toBadgeView(badge);
  }

  async updateBadge(badgeId: string, dto: UpdateBadgeDto): Promise<BadgeView> {
    await this.requireBadge(badgeId);
    return toBadgeView(await this.prisma.badge.update({ where: { id: badgeId }, data: dto }));
  }

  async giveBadge(badgeId: string, userId: string, staffId: string): Promise<void> {
    const badge = await this.requireBadge(badgeId);
    if (badge.rule !== 'MANUAL') {
      throw new ConflictException(
        'This badge is earned automatically; it cannot be given by hand.',
      );
    }
    const profile = await this.prisma.creatorProfile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundException('Creator not found.');
    await this.prisma.creatorBadge.createMany({
      data: [{ badgeId, userId, awardedByStaffId: staffId }],
      skipDuplicates: true,
    });
  }

  async takeBadge(badgeId: string, userId: string): Promise<void> {
    const badge = await this.requireBadge(badgeId);
    if (badge.rule !== 'MANUAL') {
      throw new ConflictException(
        'This badge is earned automatically; it cannot be taken by hand.',
      );
    }
    await this.prisma.creatorBadge.deleteMany({ where: { badgeId, userId } });
  }

  /** A creator's whole XP ledger, for checking a score. */
  async creatorXp(userId: string): Promise<AdminCreatorXpView> {
    const [standing, badges, events] = await Promise.all([
      this.prisma.creatorStanding.findUnique({ where: { userId } }),
      this.earnedBadges(userId),
      this.xpEntries(userId, 500),
    ]);
    return {
      xp: standing?.xp ?? 0,
      level: standing?.level ?? 'STARTER',
      streakWeeks: standing?.streakWeeks ?? 0,
      badges,
      events,
    };
  }

  async programMembers(): Promise<ProgramMember[]> {
    const standings = await this.prisma.creatorStanding.findMany({
      where: { programInvitedAt: { not: null } },
      orderBy: { xp: 'desc' },
    });
    const cards = await this.cards.cards(standings.map((standing) => standing.userId));
    return standings.flatMap((standing) => {
      const card = cards.get(standing.userId);
      return card
        ? [
            {
              ...card,
              xp: standing.xp,
              invitedAt: standing.programInvitedAt!,
              joinedAt: standing.programJoinedAt,
            },
          ]
        : [];
    });
  }

  private async earnedBadges(userId: string): Promise<EarnedBadge[]> {
    const awards = await this.prisma.creatorBadge.findMany({
      where: { userId },
      include: { badge: true },
      orderBy: { badge: { sortOrder: 'asc' } },
    });
    return awards.map(({ badge, awardedAt }) => ({ ...toBadgeView(badge), awardedAt }));
  }

  private async xpEntries(userId: string, take: number): Promise<AdminCreatorXpView['events']> {
    const events = await this.prisma.xpEvent.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { earnedAt: 'desc' }],
      take,
    });
    const campaigns = await this.prisma.campaign.findMany({
      where: { id: { in: events.flatMap((e) => (e.campaignId ? [e.campaignId] : [])) } },
      select: { id: true, title: true },
    });
    const titles = new Map(campaigns.map((campaign) => [campaign.id, campaign.title]));
    return events.map((event) => ({
      id: event.id,
      referenceId: event.referenceId,
      recordedAt: event.createdAt,
      source: event.source,
      points: event.points,
      campaignId: event.campaignId,
      campaignTitle: event.campaignId ? (titles.get(event.campaignId) ?? null) : null,
      earnedAt: event.earnedAt,
    }));
  }

  private async requireBadge(badgeId: string): Promise<Badge> {
    const badge = await this.prisma.badge.findUnique({ where: { id: badgeId } });
    if (!badge) throw new NotFoundException('Badge not found.');
    return badge;
  }
}

function programOf(standing: CreatorStanding): ProgressView['program'] {
  return { invitedAt: standing.programInvitedAt, joinedAt: standing.programJoinedAt };
}
