import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { MetricService } from '@modules/social/social.public';
import { ReviewService, SubmissionService } from '@modules/submissions/submissions.public';
import { WebhookEvent } from '../scopes';
import { toPublicCampaign, toPublicMetrics, toPublicSubmission } from './public-shapes';
import { WebhookDispatcherService } from './webhook-dispatcher.service';

/**
 * Turns what happens elsewhere into webhook events, through the hooks the other
 * modules offer (they never depend on this one). Payloads use the same shapes as the
 * Open API responses.
 */
@Injectable()
export class WebhookEventsService implements OnModuleInit {
  private readonly logger = new Logger(WebhookEventsService.name);

  constructor(
    private readonly dispatcher: WebhookDispatcherService,
    private readonly campaigns: CampaignService,
    private readonly submissions: SubmissionService,
    private readonly reviews: ReviewService,
    private readonly metrics: MetricService,
  ) {}

  onModuleInit(): void {
    this.campaigns.onPublished(async (campaign) => {
      await this.dispatcher.emit(
        campaign.organizationId,
        WebhookEvent.CampaignPublished,
        toPublicCampaign(campaign),
      );
    });
    this.campaigns.onClosed(async (campaign) => {
      await this.dispatcher.emit(
        campaign.organizationId,
        WebhookEvent.CampaignClosed,
        toPublicCampaign(campaign),
      );
    });
    this.submissions.onSubmitted(async (submission) => {
      await this.emitForCampaign(
        submission.campaignId,
        WebhookEvent.SubmissionCreated,
        toPublicSubmission(submission),
      );
    });
    this.reviews.onReviewed(async (submission, decision) => {
      const type =
        decision === 'APPROVED'
          ? WebhookEvent.SubmissionApproved
          : decision === 'REJECTED'
            ? WebhookEvent.SubmissionRejected
            : null;
      if (type) {
        await this.emitForCampaign(submission.campaignId, type, toPublicSubmission(submission));
      }
    });
    this.metrics.onRecorded(async (snapshot) => {
      await this.emitForCampaign(
        snapshot.campaignId,
        WebhookEvent.MetricsUpdated,
        toPublicMetrics(snapshot),
      );
    });
  }

  private async emitForCampaign(campaignId: string, type: string, data: unknown): Promise<void> {
    try {
      const campaign = await this.campaigns.requireCampaign(campaignId);
      await this.dispatcher.emit(campaign.organizationId, type, data);
    } catch (error) {
      this.logger.error(`Could not queue ${type} for campaign ${campaignId}: ${String(error)}`);
    }
  }
}
