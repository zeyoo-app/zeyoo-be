import { Injectable } from '@nestjs/common';
import { Campaign, Submission } from '@prisma/client';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { SubmissionService } from '@modules/submissions/submissions.public';
import { apiErrors } from '../errors';

/**
 * The existing services check that the acting member belongs to the campaign's
 * organization, and a member can belong to several. A key must only ever reach its
 * own organization's records, so each lookup is pinned to it first (404 otherwise, so
 * other organizations' ids cannot be probed).
 */
@Injectable()
export class OwnedRecords {
  constructor(
    private readonly campaigns: CampaignService,
    private readonly submissions: SubmissionService,
  ) {}

  async campaign(organizationId: string, campaignId: string): Promise<Campaign> {
    const campaign = await this.campaigns.requireCampaign(campaignId).catch(() => null);
    if (!campaign || campaign.organizationId !== organizationId) {
      throw apiErrors.notFound('Campaign');
    }
    return campaign;
  }

  async submission(organizationId: string, submissionId: string): Promise<Submission> {
    const submission = await this.submissions.requireSubmission(submissionId).catch(() => null);
    if (!submission) throw apiErrors.notFound('Submission');
    await this.campaign(organizationId, submission.campaignId).catch(() => {
      throw apiErrors.notFound('Submission');
    });
    return submission;
  }
}

export interface ListPage<T> {
  object: 'list';
  data: T[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

const DEFAULT_LIMIT = 25;

export function paginate<T>(items: T[], query: { limit?: number; offset?: number }): ListPage<T> {
  const limit = query.limit ?? DEFAULT_LIMIT;
  const offset = query.offset ?? 0;
  const data = items.slice(offset, offset + limit);
  return {
    object: 'list',
    data,
    total: items.length,
    limit,
    offset,
    hasMore: offset + data.length < items.length,
  };
}
