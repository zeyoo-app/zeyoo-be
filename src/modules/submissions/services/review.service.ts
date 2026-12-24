import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ReviewDecision, Submission, SubmissionStatus } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths } from '@platform/links';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { ReviewSubmissionDto } from '../dto/review-submission.dto';
import { SubmissionService } from './submission.service';

const STATUS_BY_DECISION: Record<ReviewDecision, SubmissionStatus> = {
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  CHANGES_REQUESTED: 'NEEDS_CHANGES',
};

const REVIEW_TITLE: Record<ReviewDecision, string> = {
  APPROVED: 'Your submission was approved',
  REJECTED: 'Your submission was rejected',
  CHANGES_REQUESTED: 'Changes were requested on your submission',
};

/** Runs after a review decision is saved; e.g. perks issues a voucher on approval. */
export type ReviewedListener = (submission: Submission, decision: ReviewDecision) => Promise<void>;

@Injectable()
export class ReviewService {
  private readonly logger = new Logger(ReviewService.name);
  private approvalGate: ((submission: Submission) => Promise<void>) | null = null;
  private readonly reviewedListeners: ReviewedListener[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly submissions: SubmissionService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly notifications: NotificationService,
  ) {}

  async review(
    submissionId: string,
    reviewerUserId: string,
    dto: ReviewSubmissionDto,
  ): Promise<Submission> {
    const submission = await this.submissions.requireSubmission(submissionId);
    await this.assertReviewer(submission, reviewerUserId);
    if (submission.status !== 'PENDING') {
      throw new ConflictException('Only a pending submission can be reviewed.');
    }

    if (dto.decision === 'APPROVED') await this.approvalGate?.(submission);

    const revisionId = await this.latestRevisionId(submissionId);
    const [, updated] = await this.prisma.$transaction([
      this.prisma.review.create({
        data: {
          submissionId,
          revisionId,
          reviewerUserId,
          decision: dto.decision,
          note: dto.note ?? null,
        },
      }),
      this.prisma.submission.update({
        where: { id: submissionId },
        data: { status: STATUS_BY_DECISION[dto.decision] },
      }),
    ]);
    await this.notifications.notify({
      userId: submission.creatorUserId,
      type: 'SUBMISSION_REVIEWED',
      title: REVIEW_TITLE[dto.decision],
      body: dto.note ?? 'Open the campaign to see the details.',
      link: AppPaths.creatorCampaignSubmissions(submission.campaignId),
    });
    await this.tellListeners(updated, dto.decision);
    return updated;
  }

  /** Approves on behalf of the campaign's auto-approve rule, recorded as automatic. */
  async approveAutomatically(submissionId: string): Promise<Submission> {
    const submission = await this.submissions.requireSubmission(submissionId);
    if (submission.status !== 'PENDING') {
      throw new ConflictException('Only a pending submission can be reviewed.');
    }
    await this.approvalGate?.(submission);
    const campaign = await this.campaigns.requireCampaign(submission.campaignId);
    const revisionId = await this.latestRevisionId(submissionId);
    const [, updated] = await this.prisma.$transaction([
      this.prisma.review.create({
        data: {
          submissionId,
          revisionId,
          reviewerUserId: campaign.createdByUserId,
          decision: 'APPROVED',
          automatic: true,
        },
      }),
      this.prisma.submission.update({
        where: { id: submissionId, status: 'PENDING' },
        data: { status: 'APPROVED' },
      }),
    ]);
    await this.notifications.notify({
      userId: submission.creatorUserId,
      type: 'SUBMISSION_REVIEWED',
      title: 'Your clip was approved',
      body: `Your clip for "${campaign.title}" passed every check. It earns once it reaches the campaign's minimum views.`,
      ar: {
        title: 'تمت الموافقة على مقطعك',
        body: `اجتاز مقطعك في حملة "${campaign.title}" كل الفحوصات، ويبدأ الربح عند بلوغ الحد الأدنى من المشاهدات.`,
      },
      link: AppPaths.creatorCampaignSubmissions(submission.campaignId),
    });
    await this.tellListeners(updated, 'APPROVED');
    return updated;
  }

  /** Called once at start-up by the clipping module: throws when a clip must not be approved. */
  registerApprovalGate(gate: (submission: Submission) => Promise<void>): void {
    this.approvalGate = gate;
  }

  /**
   * Lets another module act on a review (perks). A registration hook rather than a
   * dependency, because those modules already depend on submissions.
   */
  onReviewed(listener: ReviewedListener): void {
    this.reviewedListeners.push(listener);
  }

  // The decision is saved either way; a follow-up that fails is logged, not surfaced.
  private async tellListeners(submission: Submission, decision: ReviewDecision): Promise<void> {
    for (const listener of this.reviewedListeners) {
      try {
        await listener(submission, decision);
      } catch (error) {
        this.logger.error(`After reviewing submission ${submission.id}: ${String(error)}`);
      }
    }
  }

  /** A platform admin's ruling on an appeal; recorded as a review like any other. */
  async overrideAsAdmin(
    submissionId: string,
    adminUserId: string,
    decision: ReviewDecision,
    note: string,
  ): Promise<Submission> {
    const submission = await this.submissions.requireSubmission(submissionId);
    const revisionId = await this.latestRevisionId(submissionId);
    const [, updated] = await this.prisma.$transaction([
      this.prisma.review.create({
        data: { submissionId, revisionId, reviewerUserId: adminUserId, decision, note },
      }),
      this.prisma.submission.update({
        where: { id: submission.id },
        data: { status: STATUS_BY_DECISION[decision] },
      }),
    ]);
    await this.tellListeners(updated, decision);
    return updated;
  }

  private async assertReviewer(submission: Submission, reviewerUserId: string): Promise<void> {
    const campaign = await this.campaigns.requireCampaign(submission.campaignId);
    await this.organizations.assertMember(campaign.organizationId, reviewerUserId);
  }

  private async latestRevisionId(submissionId: string): Promise<string> {
    const revision = await this.prisma.submissionRevision.findFirst({
      where: { submissionId },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!revision) {
      throw new NotFoundException('Submission has no content to review.');
    }
    return revision.id;
  }
}
