import { Injectable } from '@nestjs/common';
import { PrismaService } from '@platform/database/prisma.service';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { MetricService } from '@modules/social/social.public';

/** The Perks tab of the company dashboard (P7). */
export interface PerksSummaryView {
  activeCampaigns: number;
  /** Perks in use across Perk campaigns: creators holding a spot plus creators rewarded. */
  perksClaimed: number;
  /** Perks offered across those campaigns. */
  perksAvailable: number;
  redeemedInStore: number;
  totalVerifiedViews: number;
}

@Injectable()
export class PerksSummaryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly metrics: MetricService,
  ) {}

  async forOrganization(organizationId: string, requesterId: string): Promise<PerksSummaryView> {
    // Checks membership.
    const all = await this.campaigns.listForOrganization(organizationId, requesterId);
    const perkCampaigns = all.filter(
      (campaign) => campaign.kind === 'PERK' && campaign.status !== 'DRAFT',
    );
    const [redeemedInStore, views] = await Promise.all([
      this.prisma.perkVoucher.count({ where: { organizationId, status: 'REDEEMED' } }),
      Promise.all(perkCampaigns.map((campaign) => this.metrics.totalViewsForCampaign(campaign.id))),
    ]);
    return {
      activeCampaigns: perkCampaigns.filter((campaign) => campaign.status === 'PUBLISHED').length,
      perksClaimed: perkCampaigns.reduce((sum, c) => sum + (c.perk?.reservedCount ?? 0), 0),
      perksAvailable: perkCampaigns.reduce((sum, c) => sum + (c.perk?.quantity ?? 0), 0),
      redeemedInStore,
      totalVerifiedViews: views.reduce((sum, count) => sum + count, 0),
    };
  }
}
