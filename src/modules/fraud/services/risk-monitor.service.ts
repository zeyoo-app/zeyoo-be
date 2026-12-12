import { Injectable, OnModuleInit } from '@nestjs/common';
import { MetricSnapshot, RiskLevel } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths } from '@platform/links';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { CreatorProfileService } from '@modules/creators/creators.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { MetricService } from '@modules/social/social.public';
import { assessEngagement } from '../domain/risk-rules';

const RANK: Record<RiskLevel, number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };

export function higherRisk(first: RiskLevel, second: RiskLevel): RiskLevel {
  return RANK[first] >= RANK[second] ? first : second;
}

export interface CampaignRiskAlert {
  creatorUserId: string;
  creatorName: string;
  level: RiskLevel;
  raisedAt: string;
}

/**
 * Watches every new view reading. Re-assesses the creator's engagement on that campaign
 * and, when the risk goes up, alerts every member of the brand at once (in-app, push and
 * email through notifications), so they can look before approving or paying more.
 *
 * Also answers "how risky is this creator overall", which payments uses to decide how
 * long new earnings wait before they can be withdrawn.
 */
@Injectable()
export class RiskMonitorService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly profiles: CreatorProfileService,
    private readonly notifications: NotificationService,
  ) {}

  onModuleInit(): void {
    this.metrics.onRecorded(async (snapshot) => {
      await this.reassess(snapshot);
    });
  }

  async reassess(
    snapshot: Pick<MetricSnapshot, 'campaignId' | 'creatorUserId'>,
  ): Promise<RiskLevel> {
    const { campaignId, creatorUserId } = snapshot;
    const readings = await this.metrics.latestReadingsByCreator(campaignId);
    const reading = readings.get(creatorUserId);
    const level = reading ? assessEngagement(reading) : 'LOW';

    const key = { campaignId_creatorUserId: { campaignId, creatorUserId } };
    const previous = await this.prisma.creatorRiskState.findUnique({ where: key });
    const rose = RANK[level] > RANK[previous?.level ?? 'LOW'];
    await this.prisma.creatorRiskState.upsert({
      where: key,
      create: { campaignId, creatorUserId, level, raisedAt: rose ? new Date() : null },
      update: { level, ...(rose ? { raisedAt: new Date() } : {}) },
    });
    if (rose) {
      await this.alertBrand(campaignId, creatorUserId, level);
    }
    return level;
  }

  /**
   * The creator's risk across Zeyoo: a confirmed fraud case makes it HIGH, an open case
   * counts at its level, and so does their engagement risk on any campaign.
   */
  async creatorRiskLevel(creatorUserId: string): Promise<RiskLevel> {
    const [cases, states] = await Promise.all([
      this.prisma.fraudCase.findMany({
        where: { creatorUserId, status: { in: ['OPEN', 'RESOLVED'] } },
        select: { status: true, level: true },
      }),
      this.prisma.creatorRiskState.findMany({
        where: { creatorUserId },
        select: { level: true },
      }),
    ]);
    let level: RiskLevel = 'LOW';
    for (const fraudCase of cases) {
      level = higherRisk(level, fraudCase.status === 'RESOLVED' ? 'HIGH' : fraudCase.level);
    }
    for (const state of states) {
      level = higherRisk(level, state.level);
    }
    return level;
  }

  /** Creators on the campaign whose risk is above LOW, newest rise first. */
  async alertsForCampaign(campaignId: string, requesterId: string): Promise<CampaignRiskAlert[]> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    const states = await this.prisma.creatorRiskState.findMany({
      where: { campaignId, level: { in: ['MEDIUM', 'HIGH'] } },
      orderBy: { raisedAt: 'desc' },
    });
    const names = await this.profiles.summariesByUserIds(states.map((s) => s.creatorUserId));
    return states.map((state) => ({
      creatorUserId: state.creatorUserId,
      creatorName: names.get(state.creatorUserId)?.displayName ?? 'Creator',
      level: state.level,
      raisedAt: (state.raisedAt ?? state.updatedAt).toISOString(),
    }));
  }

  private async alertBrand(
    campaignId: string,
    creatorUserId: string,
    level: RiskLevel,
  ): Promise<void> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    const [memberIds, names] = await Promise.all([
      this.organizations.memberUserIds(campaign.organizationId),
      this.profiles.summariesByUserIds([creatorUserId]),
    ]);
    const creator = names.get(creatorUserId)?.displayName ?? 'A creator';
    const body =
      level === 'HIGH'
        ? `${creator}'s posts on "${campaign.title}" show more interactions than views, a strong sign of fake engagement. Check before approving or paying more.`
        : `${creator}'s posts on "${campaign.title}" show engagement with no recorded views. Check before approving or paying more.`;
    for (const userId of memberIds) {
      await this.notifications.notify({
        userId,
        type: 'FRAUD_RISK_ALERT',
        title: level === 'HIGH' ? 'High fraud risk on a campaign' : 'Possible fraud on a campaign',
        body,
        link: AppPaths.brandCampaign(campaignId),
      });
    }
  }
}
