import { Injectable } from '@nestjs/common';
import { Campaign, RiskLevel } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths } from '@platform/links';
import { AgreedTerms, CampaignService, OutreachService } from '@modules/campaigns/campaigns.public';
import { PlatformSettingsService } from '@modules/entitlements/entitlements.public';
import { assessEngagement, FraudService, RiskMonitorService } from '@modules/fraud/fraud.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { MetricService } from '@modules/social/social.public';
import { SubmissionService } from '@modules/submissions/submissions.public';
import { calculateCreatorEntitlement } from '../domain/earnings-calculator';
import { cashTermsOf } from '../domain/cash-terms';
import { Money } from '../domain/money';
import { FundingService } from './funding.service';
import { LedgerService } from './ledger.service';

export interface CreatorSettlement {
  creatorUserId: string;
  /** Counted views: what the payment is worked out on. */
  views: number;
  /** Total credited to the creator for this campaign, including this pass. */
  accruedMinor: number;
  /** Newly credited by this pass. */
  creditedNowMinor: number;
  /** An open or confirmed fraud case is stopping this creator's earnings. */
  paused: boolean;
}

export interface CampaignEarnings {
  campaignId: string;
  currencyCode: string;
  spentMinor: number;
  creators: {
    creatorUserId: string;
    /** Raw views across the creator's posts. */
    views: number;
    /** Views that count toward pay. */
    countedViews: number;
    accruedMinor: number;
    paused: boolean;
    risk: RiskLevel;
    /** 0 to 100 from the view-risk rules; 40+ warns the brand, 70+ pauses earnings. */
    riskScore: number;
    /** The rules behind the score, e.g. SPIKE, HOLLOW_ENGAGEMENT. */
    riskSignals: string[];
  }[];
}

export interface CreatorCampaignEarnings {
  campaignId: string;
  campaignTitle: string;
  currencyCode: string;
  /** Raw views across the creator's posts. */
  views: number;
  /** Views that count toward pay, after paid views and repeat viewers are taken out. */
  countedViews: number;
  /** Every post's counted views are frozen, so these earnings won't change. */
  final: boolean;
  /** When the earnings become final (or became final); null until a post is tracked. */
  finalAt: Date | null;
  accruedMinor: number;
  /** The most the creator can earn from the campaign; null when it has no per-creator limit. */
  capMinor: number | null;
  /** A fraud review is stopping new earnings on this campaign. */
  paused: boolean;
}

export interface SettlementSummary {
  campaignId: string;
  currencyCode: string;
  creators: CreatorSettlement[];
  totalAccruedMinor: number;
  budgetRemainingMinor: number;
}

/**
 * What approving (or syncing) would pay one creator right now for a given view count,
 * worked out exactly as a settlement pass would, but without crediting anything.
 */
export interface PayoutQuote {
  currencyCode: string;
  rewardType: Campaign['rewardType'];
  /** Per 1,000 views for PER_VIEW; per approved item for FIXED_PER_ITEM. */
  rewardMinor: number;
  views: number;
  /** What these views earn in total, after the per-creator limit. */
  entitledMinor: number;
  /** Already credited to the creator on this campaign. */
  alreadyPaidMinor: number;
  /** Credited now: the rest of the entitlement, as far as the funded budget goes. */
  payNowMinor: number;
  /** The most one creator may earn; null when there is no limit. */
  capMinor: number | null;
  budgetRemainingMinor: number;
  /** What is holding the amount below rate × views, if anything. */
  limitedBy: 'cap' | 'budget' | null;
  /** A fraud review is stopping this creator's earnings. */
  paused: boolean;
}

const MINOR_UNITS_PER_MAJOR = 100;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NO_ENGAGEMENT = { views: 0, likes: 0, comments: 0, shares: 0 };

/**
 * Turns approved submissions and their latest view counts into creator earnings.
 * Nothing pays on its own: a creator is credited only when the brand acts — approving
 * the submission, or paying for views gained since. Idempotent: each payment credits
 * only what a creator is newly entitled to, and never more than the campaign's budget
 * or what its brand has actually funded.
 */
@Injectable()
export class EarningsSettlementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly submissions: SubmissionService,
    private readonly metrics: MetricService,
    private readonly funding: FundingService,
    private readonly ledger: LedgerService,
    private readonly notifications: NotificationService,
    private readonly fraud: FraudService,
    private readonly risk: RiskMonitorService,
    private readonly settings: PlatformSettingsService,
    private readonly outreach: OutreachService,
  ) {}

  async settleCampaign(campaignId: string, requesterId: string): Promise<SettlementSummary> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    return this.settle(campaign);
  }

  /** Where the campaign stands now, without crediting anything. */
  async getCampaignEarnings(campaignId: string, requesterId: string): Promise<CampaignEarnings> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    const [readings, counted, accruedByCreator, pausedCreatorIds, risks] = await Promise.all([
      this.metrics.latestReadingsByCreator(campaignId),
      this.metrics.latestCountedViewsByCreator(campaignId),
      this.accruedByCreator(campaignId),
      this.fraud.pausedCreatorIds(campaignId),
      this.risk.risksForCampaign(campaignId),
    ]);
    const creatorIds = new Set([...readings.keys(), ...accruedByCreator.keys()]);
    return {
      campaignId,
      currencyCode: campaign.currencyCode,
      spentMinor: sum(accruedByCreator.values()),
      creators: [...creatorIds].map((creatorUserId) => ({
        creatorUserId,
        views: readings.get(creatorUserId)?.views ?? 0,
        countedViews: counted.get(creatorUserId) ?? 0,
        accruedMinor: accruedByCreator.get(creatorUserId) ?? 0,
        paused: pausedCreatorIds.has(creatorUserId),
        // The stored score; readings from before it existed fall back to the old rule.
        risk:
          risks.get(creatorUserId)?.level ??
          assessEngagement(readings.get(creatorUserId) ?? NO_ENGAGEMENT),
        riskScore: risks.get(creatorUserId)?.score ?? 0,
        riskSignals: risks.get(creatorUserId)?.signals ?? [],
      })),
    };
  }

  /** What one creator has earned from each campaign they submitted to, and their cap in each. */
  async getCreatorEarnings(creatorUserId: string): Promise<CreatorCampaignEarnings[]> {
    const campaignIds = [...new Set(await this.submissions.campaignIdsForCreator(creatorUserId))];
    if (campaignIds.length === 0) {
      return [];
    }
    const [campaigns, viewsByCampaign, accrued, pausedCampaignIds] = await Promise.all([
      this.campaigns.findManyByIds(campaignIds),
      this.metrics.viewTotalsByCampaignForCreator(creatorUserId),
      this.prisma.creatorEarning.findMany({
        where: { creatorUserId, campaignId: { in: campaignIds } },
      }),
      this.fraud.pausedCampaignIds(creatorUserId),
    ]);
    const accruedByCampaign = new Map(accrued.map((row) => [row.campaignId, row.accruedAmount]));
    return campaigns.map((campaign) => ({
      campaignId: campaign.id,
      campaignTitle: campaign.title,
      currencyCode: campaign.currencyCode,
      views: viewsByCampaign.get(campaign.id)?.views ?? 0,
      countedViews: viewsByCampaign.get(campaign.id)?.countedViews ?? 0,
      final: viewsByCampaign.get(campaign.id)?.final ?? false,
      finalAt: viewsByCampaign.get(campaign.id)?.finalAt ?? null,
      accruedMinor: accruedByCampaign.get(campaign.id) ?? 0,
      capMinor: campaign.maxRewardPerCreatorAmount,
      paused: pausedCampaignIds.has(campaign.id),
    }));
  }

  /**
   * The payout for one creator at a given view count, as the next settlement would make
   * it. Callers check access to the campaign first.
   */
  async quote(campaign: Campaign, creatorUserId: string, views: number): Promise<PayoutQuote> {
    const [spendableMinor, accruedByCreator, pausedCreatorIds, terms] = await Promise.all([
      this.spendableMinor(campaign),
      this.accruedByCreator(campaign.id),
      this.fraud.pausedCreatorIds(campaign.id),
      this.outreach.agreedTermsFor(campaign.id, creatorUserId),
    ]);
    const budgetRemainingMinor = Math.max(0, spendableMinor - sum(accruedByCreator.values()));
    const alreadyPaidMinor = accruedByCreator.get(creatorUserId) ?? 0;
    const entitledMinor = this.entitledMinor(campaign, views, terms);
    const owedMinor = Math.max(0, entitledMinor - alreadyPaidMinor);
    const paused = pausedCreatorIds.has(creatorUserId);
    const payNowMinor = paused ? 0 : Math.min(owedMinor, budgetRemainingMinor);
    const capMinor = campaign.maxRewardPerCreatorAmount;
    const uncappedMinor = this.entitledMinor(
      { ...campaign, maxRewardPerCreatorAmount: null },
      views,
      terms,
    );
    return {
      currencyCode: campaign.currencyCode,
      rewardType: cashTermsOf(campaign).rewardType,
      rewardMinor: terms?.rewardAmount ?? cashTermsOf(campaign).rewardAmount,
      views,
      entitledMinor,
      alreadyPaidMinor,
      payNowMinor,
      capMinor,
      budgetRemainingMinor,
      limitedBy:
        !paused && owedMinor > budgetRemainingMinor
          ? 'budget'
          : capMinor !== null && uncappedMinor > capMinor
            ? 'cap'
            : null,
      paused,
    };
  }

  /**
   * Pays one approved creator what their recorded views have earned and they haven't
   * been paid yet, for the brand who approved it. Callers check access first.
   */
  async payCreator(campaign: Campaign, creatorUserId: string): Promise<CreatorSettlement> {
    const summary = await this.settle(campaign, creatorUserId);
    return (
      summary.creators[0] ?? {
        creatorUserId,
        views: 0,
        accruedMinor: 0,
        creditedNowMinor: 0,
        paused: false,
      }
    );
  }

  private async settle(campaign: Campaign, onlyCreatorId?: string): Promise<SettlementSummary> {
    const campaignId = campaign.id;
    const [
      approvedIds,
      viewsByCreator,
      spendableMinor,
      accruedByCreator,
      pausedCreatorIds,
      termsByCreator,
    ] = await Promise.all([
      this.submissions.approvedCreatorIds(campaignId),
      // Paid on counted views, never raw: paid views and repeat viewers are left out.
      this.metrics.latestCountedViewsByCreator(campaignId),
      this.spendableMinor(campaign),
      this.accruedByCreator(campaignId),
      this.fraud.pausedCreatorIds(campaignId),
      this.outreach.agreedTermsByCreator(campaignId),
    ]);

    const creatorIds = onlyCreatorId
      ? approvedIds.filter((id) => id === onlyCreatorId)
      : approvedIds;
    let budgetRemainingMinor = spendableMinor - sum(accruedByCreator.values());
    const creators: CreatorSettlement[] = [];
    // Sequential on purpose: each credit shrinks the budget the next one may use.
    for (const creatorUserId of creatorIds) {
      const views = viewsByCreator.get(creatorUserId) ?? 0;
      const alreadyAccrued = accruedByCreator.get(creatorUserId) ?? 0;
      const entitledMinor = this.entitledMinor(
        campaign,
        views,
        termsByCreator.get(creatorUserId) ?? null,
      );
      const paused = pausedCreatorIds.has(creatorUserId);
      const creditMinor = paused
        ? 0
        : Math.max(0, Math.min(entitledMinor - alreadyAccrued, budgetRemainingMinor));
      const credited =
        creditMinor > 0 &&
        (await this.accrue(campaign, creatorUserId, creditMinor, alreadyAccrued));
      const creditedNowMinor = credited ? creditMinor : 0;
      if (credited) {
        const availableAt = await this.holdForRisk(campaign, creatorUserId, creditMinor);
        await this.notifyCredited(campaign, creatorUserId, creditMinor, availableAt);
      }
      budgetRemainingMinor -= creditedNowMinor;
      creators.push({
        creatorUserId,
        views,
        accruedMinor: alreadyAccrued + creditedNowMinor,
        creditedNowMinor,
        paused,
      });
    }

    return {
      campaignId,
      currencyCode: campaign.currencyCode,
      creators,
      totalAccruedMinor: spendableMinor - budgetRemainingMinor,
      budgetRemainingMinor,
    };
  }

  /**
   * Holds newly credited money for as long as the creator's risk level calls for
   * (platform settings: 0 / 7 / 14 days by default). Returns when it can be withdrawn,
   * or null when it is available at once.
   */
  private async holdForRisk(
    campaign: Campaign,
    creatorUserId: string,
    creditMinor: number,
  ): Promise<Date | null> {
    const level = await this.risk.creatorRiskLevel(creatorUserId);
    const days = await this.settings.riskDelayDays(level);
    if (days <= 0) return null;
    const availableAt = new Date(Date.now() + days * MS_PER_DAY);
    await this.prisma.earningHold.create({
      data: {
        creatorUserId,
        campaignId: campaign.id,
        amount: creditMinor,
        currencyCode: campaign.currencyCode,
        riskLevel: level,
        availableAt,
      },
    });
    return availableAt;
  }

  private notifyCredited(
    campaign: Campaign,
    creatorUserId: string,
    creditMinor: number,
    availableAt: Date | null,
  ): Promise<void> {
    const amount = `${(creditMinor / MINOR_UNITS_PER_MAJOR).toFixed(2)} ${campaign.currencyCode}`;
    const when = availableAt
      ? ` It clears for withdrawal on ${availableAt.toISOString().slice(0, 10)}.`
      : '';
    return this.notifications.notify({
      userId: creatorUserId,
      type: 'EARNING_CREDITED',
      title: `You earned ${amount}`,
      body: `New views on "${campaign.title}" added ${amount} to your balance.${when}`,
      link: AppPaths.creatorWallet,
    });
  }

  /**
   * What `views` earn one creator: at their agreed terms when they negotiated some
   * (outreach), else the campaign's standard reward. The per-creator cap still applies,
   * and the caller still limits it to the budget.
   */
  private entitledMinor(
    campaign: Campaign,
    views: number,
    agreed: AgreedTerms | null = null,
  ): number {
    const { currencyCode } = campaign;
    const maxPerCreator = campaign.maxRewardPerCreatorAmount;
    const terms = cashTermsOf(campaign);
    return calculateCreatorEntitlement({
      rewardType: terms.rewardType,
      reward: Money.of(agreed?.rewardAmount ?? terms.rewardAmount, currencyCode),
      postCount: agreed?.postCount ?? 1,
      views,
      maxPerCreator: maxPerCreator === null ? null : Money.of(maxPerCreator, currencyCode),
    }).amountMinor;
  }

  // Nothing beyond the budget can be paid, and nothing beyond what was funded.
  private async spendableMinor(campaign: Campaign): Promise<number> {
    const fundedMinor = await this.funding.totalSucceededMinor(campaign.id);
    return Math.min(cashTermsOf(campaign).budgetAmount, fundedMinor);
  }

  private async accruedByCreator(campaignId: string): Promise<Map<string, number>> {
    const rows = await this.prisma.creatorEarning.findMany({ where: { campaignId } });
    return new Map(rows.map((row) => [row.creatorUserId, row.accruedAmount]));
  }

  /**
   * Claims the credit on the creator's running total first — a conditional write, so
   * two concurrent passes cannot both credit the same amount — then posts it to the
   * ledger, releasing the claim if the posting fails. Returns false when another
   * pass won the claim.
   */
  private async accrue(
    campaign: Campaign,
    creatorUserId: string,
    creditMinor: number,
    previousMinor: number,
  ): Promise<boolean> {
    const newTotalMinor = previousMinor + creditMinor;
    if (!(await this.claim(campaign, creatorUserId, previousMinor, newTotalMinor))) {
      return false;
    }
    try {
      await this.ledger.recordEarning(
        campaign.organizationId,
        creatorUserId,
        Money.of(creditMinor, campaign.currencyCode),
        `earning:${campaign.id}:${creatorUserId}:${newTotalMinor}`,
      );
    } catch (error) {
      await this.claim(campaign, creatorUserId, newTotalMinor, previousMinor);
      throw error;
    }
    return true;
  }

  private async claim(
    campaign: Campaign,
    creatorUserId: string,
    expectedTotalMinor: number,
    newTotalMinor: number,
  ): Promise<boolean> {
    const where = { campaignId: campaign.id, creatorUserId };
    const updated = await this.prisma.creatorEarning.updateMany({
      where: { ...where, accruedAmount: expectedTotalMinor },
      data: { accruedAmount: newTotalMinor },
    });
    if (updated.count > 0) {
      return true;
    }
    if (expectedTotalMinor !== 0) {
      return false;
    }
    return this.createFirstClaim(campaign, creatorUserId, newTotalMinor);
  }

  private async createFirstClaim(
    campaign: Campaign,
    creatorUserId: string,
    totalMinor: number,
  ): Promise<boolean> {
    try {
      await this.prisma.creatorEarning.create({
        data: {
          campaignId: campaign.id,
          creatorUserId,
          accruedAmount: totalMinor,
          currencyCode: campaign.currencyCode,
        },
      });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) {
        return false;
      }
      throw error;
    }
  }
}

function sum(values: Iterable<number>): number {
  return [...values].reduce((total, value) => total + value, 0);
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002'
  );
}
