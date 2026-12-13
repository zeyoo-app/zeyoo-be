import { Injectable, OnModuleInit } from '@nestjs/common';
import { MetricSnapshot, RiskLevel } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths } from '@platform/links';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { CreatorProfileService } from '@modules/creators/creators.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { MetricService } from '@modules/social/social.public';
import {
  assessEngagement,
  riskLevelForScore,
  scoreViewRisk,
  VIEW_RISK_RULES,
  ViewRisk,
  ViewRiskSignal,
} from '../domain/risk-rules';
import { FraudService } from './fraud.service';

const RANK: Record<RiskLevel, number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };

export function higherRisk(first: RiskLevel, second: RiskLevel): RiskLevel {
  return RANK[first] >= RANK[second] ? first : second;
}

export interface CampaignRiskAlert {
  creatorUserId: string;
  creatorName: string;
  level: RiskLevel;
  /** 0 to 100 from the view-risk rules. */
  score: number;
  /** The rules behind the score, e.g. SPIKE, HOLLOW_ENGAGEMENT. */
  signals: string[];
  raisedAt: string;
}

/** A creator's stored risk on one campaign. */
export interface CreatorCampaignRisk {
  level: RiskLevel;
  score: number;
  signals: string[];
}

/** What the brand is told each signal means, in the alert. */
const SIGNAL_TEXT: Record<ViewRiskSignal, string> = {
  INTERACTIONS_EXCEED_VIEWS: 'more interactions than views',
  INTERACTIONS_WITHOUT_VIEWS: 'engagement with no recorded views',
  SPIKE: 'a sudden jump in views without matching likes or comments',
  HOLLOW_ENGAGEMENT: 'very few likes or comments for the views',
  WRONG_AUDIENCE: "most views from outside the campaign's countries",
  NO_WATCHING: 'views lasting under 2 seconds on average',
};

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
    private readonly fraud: FraudService,
  ) {}

  onModuleInit(): void {
    this.metrics.onRecorded(async (snapshot) => {
      await this.reassess(snapshot);
    });
  }

  /**
   * Scores each of the creator's posts on the campaign from its reads, keeps the riskiest
   * as the creator's score, and acts on the level it falls in: MEDIUM warns the brand,
   * HIGH also opens a fraud case, which pauses the creator's earnings.
   */
  async reassess(
    snapshot: Pick<MetricSnapshot, 'campaignId' | 'creatorUserId'>,
  ): Promise<RiskLevel> {
    const { campaignId, creatorUserId } = snapshot;
    const risk = await this.scoreCreator(campaignId, creatorUserId);
    const { level } = risk;

    const key = { campaignId_creatorUserId: { campaignId, creatorUserId } };
    const previous = await this.prisma.creatorRiskState.findUnique({ where: key });
    const rose = RANK[level] > RANK[previous?.level ?? 'LOW'];
    const state = { level, score: risk.score, signals: risk.signals };
    await this.prisma.creatorRiskState.upsert({
      where: key,
      create: { campaignId, creatorUserId, ...state, raisedAt: rose ? new Date() : null },
      update: { ...state, ...(rose ? { raisedAt: new Date() } : {}) },
    });
    if (rose) {
      await this.alertBrand(campaignId, creatorUserId, risk);
      if (level === 'HIGH') {
        await this.fraud.openAutomaticCase(
          campaignId,
          creatorUserId,
          `Opened automatically: view-risk score ${risk.score}/100 (${describe(risk.signals)}).`,
        );
      }
    }
    return level;
  }

  /** The riskiest of the creator's posts on the campaign. */
  private async scoreCreator(campaignId: string, creatorUserId: string): Promise<ViewRisk> {
    const latest = await this.metrics.latestByPlatformForCreator(campaignId, creatorUserId);
    // The campaign has no target countries yet, so the wrong-audience rule is skipped
    // until it does; the rule itself is ready for them.
    const targetCountries = null;
    let riskiest: ViewRisk = { score: 0, level: 'LOW', signals: [] };
    for (const snapshot of latest.values()) {
      const risk = snapshot.submissionId
        ? scoreViewRisk({
            readings: await this.metrics.readingsForPost(snapshot.submissionId, snapshot.platform),
            targetCountries,
          })
        : legacyRisk(snapshot);
      if (risk.score > riskiest.score) riskiest = risk;
    }
    return riskiest;
  }

  /** Each creator's stored risk on the campaign, for the brand's earnings view. */
  async risksForCampaign(campaignId: string): Promise<Map<string, CreatorCampaignRisk>> {
    const states = await this.prisma.creatorRiskState.findMany({ where: { campaignId } });
    return new Map(
      states.map((state) => [
        state.creatorUserId,
        { level: state.level, score: state.score, signals: state.signals },
      ]),
    );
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
      score: state.score,
      signals: state.signals,
      raisedAt: (state.raisedAt ?? state.updatedAt).toISOString(),
    }));
  }

  private async alertBrand(
    campaignId: string,
    creatorUserId: string,
    risk: ViewRisk,
  ): Promise<void> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    const [memberIds, names] = await Promise.all([
      this.organizations.memberUserIds(campaign.organizationId),
      this.profiles.summariesByUserIds([creatorUserId]),
    ]);
    const creator = names.get(creatorUserId)?.displayName ?? 'A creator';
    const reasons = describe(risk.signals);
    const body =
      risk.level === 'HIGH'
        ? `${creator}'s posts on "${campaign.title}" scored ${risk.score}/100 for view risk (${reasons}). Their earnings are paused while staff review it.`
        : `${creator}'s posts on "${campaign.title}" scored ${risk.score}/100 for view risk (${reasons}). Check before approving or paying more.`;
    for (const userId of memberIds) {
      await this.notifications.notify({
        userId,
        type: 'FRAUD_RISK_ALERT',
        title:
          risk.level === 'HIGH' ? 'High fraud risk on a campaign' : 'Possible fraud on a campaign',
        body,
        link: AppPaths.brandCampaign(campaignId),
      });
    }
  }
}

function describe(signals: ViewRiskSignal[]): string {
  return signals.map((signal) => SIGNAL_TEXT[signal]).join('; ');
}

/** A reading with no post behind it (entered before tracking) keeps the old rule. */
function legacyRisk(reading: {
  views: number;
  likes: number;
  comments: number;
  shares: number;
}): ViewRisk {
  const level = assessEngagement(reading);
  const signal: ViewRiskSignal | null =
    level === 'HIGH'
      ? 'INTERACTIONS_EXCEED_VIEWS'
      : level === 'MEDIUM'
        ? 'INTERACTIONS_WITHOUT_VIEWS'
        : null;
  const score = signal ? VIEW_RISK_RULES.points[signal] : 0;
  return { score, level: riskLevelForScore(score), signals: signal ? [signal] : [] };
}
