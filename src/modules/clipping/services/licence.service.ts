import { ConflictException, ForbiddenException, HttpStatus, Injectable } from '@nestjs/common';
import { Campaign, ClipLicence } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { ApplicationService } from '@modules/applications/applications.public';
import { CampaignService, isClipProgramme } from '@modules/campaigns/campaigns.public';

/** Goes up when the licence wording changes, so everyone agrees to the new one. */
export const LICENCE_VERSION = 1;

/**
 * The clipper's side of the rights: they may cut and post the sources while the campaign
 * runs, and agree not to post the raw source or use it afterwards. Agreeing also joins the
 * campaign.
 */
@Injectable()
export class LicenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly applications: ApplicationService,
  ) {}

  async agree(campaignId: string, creatorUserId: string): Promise<ClipLicence> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    if (!isClipProgramme(campaign)) {
      throw new ConflictException('This campaign does not take clips.');
    }
    this.assertRunning(campaign);
    await this.applications.joinBySubmitting(campaignId, creatorUserId, true);
    const key = { campaignId_creatorUserId: { campaignId, creatorUserId } };
    return this.prisma.clipLicence.upsert({
      where: key,
      create: { campaignId, creatorUserId, version: LICENCE_VERSION },
      update: { version: LICENCE_VERSION, agreedAt: new Date() },
    });
  }

  async find(campaignId: string, creatorUserId: string): Promise<ClipLicence | null> {
    const licence = await this.prisma.clipLicence.findUnique({
      where: { campaignId_creatorUserId: { campaignId, creatorUserId } },
    });
    return licence?.version === LICENCE_VERSION ? licence : null;
  }

  /** The clipper agreed, and the campaign the licence runs with is still on. */
  async assertActive(campaign: Campaign, creatorUserId: string): Promise<void> {
    this.assertRunning(campaign);
    if (!(await this.find(campaign.id, creatorUserId))) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        code: 'CLIP_LICENCE_REQUIRED',
        message: 'Agree to the clipping rules first.',
      });
    }
  }

  private assertRunning(campaign: Campaign): void {
    if (campaign.status !== 'PUBLISHED' || campaign.endDate < startOfToday()) {
      throw new ConflictException('This campaign has ended, so its videos can no longer be used.');
    }
  }
}

/** A campaign runs through the whole of its last day. */
function startOfToday(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}
