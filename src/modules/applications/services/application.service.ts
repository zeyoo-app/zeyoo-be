import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Application, ApplicationStatus, Campaign } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths } from '@platform/links';
import { CampaignService, InvitationService } from '@modules/campaigns/campaigns.public';
import { CreatorProfileService, CreatorSummary } from '@modules/creators/creators.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { NearbyService } from '@modules/nearby/nearby.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { ApplyToCampaignDto } from '../dto/apply.dto';

export type ApplicationWithCampaign = Application & {
  campaign: {
    id: string;
    title: string;
    platform: Campaign['platform'];
    status: Campaign['status'];
  };
};

export type ApplicationWithCreator = Application & {
  creator: Pick<CreatorSummary, 'displayName' | 'username' | 'avatarUrl'> | null;
};

type ReviewOutcome = Extract<ApplicationStatus, 'APPROVED' | 'DECLINED'>;

@Injectable()
export class ApplicationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly invitations: InvitationService,
    private readonly organizations: OrganizationService,
    private readonly notifications: NotificationService,
    private readonly profiles: CreatorProfileService,
    private readonly nearby: NearbyService,
  ) {}

  async apply(
    campaignId: string,
    creatorUserId: string,
    dto: ApplyToCampaignDto,
  ): Promise<Application> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    this.assertOpenForApplications(campaign);
    const fromInvitation = await this.resolveInvitationEligibility(campaign, creatorUserId);
    await this.assertNotAlreadyApplied(campaignId, creatorUserId);
    await this.nearby.assertMayJoin(campaign, creatorUserId);

    const application = await this.prisma.application.create({
      data: {
        campaignId,
        creatorUserId,
        source: fromInvitation ? 'INVITATION' : 'DIRECT',
        acceptedTerms: dto.acceptedTerms,
        message: dto.message ?? null,
      },
    });
    if (fromInvitation) {
      await this.invitations.markAccepted(campaignId, creatorUserId);
    }
    await this.tellBrandTeam(campaign, creatorUserId);
    return application;
  }

  listOwn(creatorUserId: string): Promise<ApplicationWithCampaign[]> {
    return this.prisma.application.findMany({
      where: { creatorUserId },
      orderBy: { createdAt: 'desc' },
      include: { campaign: { select: { id: true, title: true, platform: true, status: true } } },
    });
  }

  async summaryForCampaign(campaignId: string): Promise<{ total: number; approved: number }> {
    const [total, approved] = await Promise.all([
      this.prisma.application.count({ where: { campaignId } }),
      this.prisma.application.count({ where: { campaignId, status: 'APPROVED' } }),
    ]);
    return { total, approved };
  }

  async hasApprovedApplication(campaignId: string, creatorUserId: string): Promise<boolean> {
    const application = await this.prisma.application.findUnique({
      where: { campaignId_creatorUserId: { campaignId, creatorUserId } },
      select: { status: true },
    });
    return application?.status === 'APPROVED';
  }

  /**
   * Lets a creator take part by submitting content, with no separate application to
   * wait on: the brand reviews the submission itself. The application row is still
   * recorded — approved at once — because it is what marks a creator as taking part
   * (analytics, invitations, the terms they accepted). The rules an application used to
   * enforce still hold: the campaign must be open, a private campaign needs an
   * invitation, and a newcomer must accept the terms. A creator the brand already
   * declined stays declined.
   */
  async joinBySubmitting(
    campaignId: string,
    creatorUserId: string,
    acceptedTerms: boolean | undefined,
  ): Promise<void> {
    const existing = await this.prisma.application.findUnique({
      where: { campaignId_creatorUserId: { campaignId, creatorUserId } },
    });
    if (existing?.status === 'APPROVED') {
      return;
    }
    if (existing?.status === 'DECLINED') {
      throw new ForbiddenException('The brand declined your participation in this campaign.');
    }

    const campaign = await this.campaigns.requireCampaign(campaignId);
    if (campaign.status !== 'PUBLISHED') {
      throw new ConflictException('This campaign is not accepting submissions.');
    }
    if (existing) {
      // An application sent under the old flow, still pending or withdrawn: submitting is
      // the creator's way of joining now, and the brand reviews the content instead.
      await this.prisma.application.update({
        where: { id: existing.id },
        data: { status: 'APPROVED', decidedAt: new Date() },
      });
      return;
    }

    if (acceptedTerms !== true) {
      throw new BadRequestException("Accept the campaign's terms to submit.");
    }
    const fromInvitation = await this.resolveInvitationEligibility(campaign, creatorUserId);
    await this.nearby.assertMayJoin(campaign, creatorUserId);
    await this.prisma.application.create({
      data: {
        campaignId,
        creatorUserId,
        source: fromInvitation ? 'INVITATION' : 'DIRECT',
        acceptedTerms: true,
        status: 'APPROVED',
        decidedAt: new Date(),
      },
    });
    if (fromInvitation) {
      await this.invitations.markAccepted(campaignId, creatorUserId);
    }
  }

  async withdraw(applicationId: string, creatorUserId: string): Promise<Application> {
    const application = await this.loadOrThrow(applicationId);
    if (application.creatorUserId !== creatorUserId) {
      throw new ForbiddenException('You can only withdraw your own application.');
    }
    if (application.status !== 'PENDING') {
      throw new ConflictException('Only a pending application can be withdrawn.');
    }
    return this.prisma.application.update({
      where: { id: application.id },
      data: { status: 'WITHDRAWN' },
    });
  }

  async listForCampaign(
    campaignId: string,
    requesterId: string,
  ): Promise<ApplicationWithCreator[]> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    const applications = await this.prisma.application.findMany({
      where: { campaignId },
      orderBy: { createdAt: 'desc' },
    });
    const creators = await this.profiles.summariesByUserIds(
      applications.map((application) => application.creatorUserId),
    );
    return applications.map((application) => {
      const creator = creators.get(application.creatorUserId);
      return {
        ...application,
        creator: creator
          ? {
              displayName: creator.displayName,
              username: creator.username,
              avatarUrl: creator.avatarUrl,
            }
          : null,
      };
    });
  }

  approve(applicationId: string, requesterId: string): Promise<Application> {
    return this.review(applicationId, requesterId, 'APPROVED');
  }

  decline(applicationId: string, requesterId: string): Promise<Application> {
    return this.review(applicationId, requesterId, 'DECLINED');
  }

  private async review(
    applicationId: string,
    requesterId: string,
    outcome: ReviewOutcome,
  ): Promise<Application> {
    const application = await this.loadOrThrow(applicationId);
    const campaign = await this.campaigns.requireCampaign(application.campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    if (application.status !== 'PENDING') {
      throw new ConflictException('Only a pending application can be reviewed.');
    }
    const decided = await this.prisma.application.update({
      where: { id: application.id },
      data: { status: outcome, decidedByUserId: requesterId, decidedAt: new Date() },
    });
    await this.notifications.notify({
      userId: application.creatorUserId,
      type: 'APPLICATION_REVIEWED',
      title:
        outcome === 'APPROVED' ? 'Your application was approved' : 'Your application was declined',
      body:
        outcome === 'APPROVED'
          ? `You can now submit content to "${campaign.title}".`
          : `The brand did not approve your application to "${campaign.title}".`,
      link: AppPaths.creatorCampaign(campaign.id),
    });
    return decided;
  }

  /** A new application is news for everyone on the brand's team who can review it. */
  private async tellBrandTeam(campaign: Campaign, creatorUserId: string): Promise<void> {
    const [summary] = (await this.profiles.summariesByUserIds([creatorUserId])).values();
    const name = summary?.displayName ?? 'A creator';
    const memberIds = await this.organizations.memberUserIds(campaign.organizationId);
    await Promise.all(
      memberIds.map((userId) =>
        this.notifications.notify({
          userId,
          type: 'APPLICATION_RECEIVED',
          title: 'New application',
          body: `${name} applied to "${campaign.title}".`,
          link: AppPaths.brandCampaign(campaign.id),
        }),
      ),
    );
  }

  private assertOpenForApplications(campaign: Campaign): void {
    if (campaign.status !== 'PUBLISHED') {
      throw new ConflictException('This campaign is not open for applications.');
    }
  }

  /**
   * Whether this application answers an invitation. Brands can invite creators to public
   * campaigns too, so the invitation is checked either way; only a private campaign
   * requires one.
   */
  private async resolveInvitationEligibility(
    campaign: Campaign,
    creatorUserId: string,
  ): Promise<boolean> {
    const invited = await this.invitations.hasPendingInvitation(campaign.id, creatorUserId);
    if (!invited && campaign.visibility === 'PRIVATE') {
      throw new ForbiddenException('This campaign is private; an invitation is required to apply.');
    }
    return invited;
  }

  private async assertNotAlreadyApplied(campaignId: string, creatorUserId: string): Promise<void> {
    const existing = await this.prisma.application.findUnique({
      where: { campaignId_creatorUserId: { campaignId, creatorUserId } },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('You have already applied to this campaign.');
    }
  }

  private async loadOrThrow(applicationId: string): Promise<Application> {
    const application = await this.prisma.application.findUnique({ where: { id: applicationId } });
    if (!application) {
      throw new NotFoundException('Application not found.');
    }
    return application;
  }
}
