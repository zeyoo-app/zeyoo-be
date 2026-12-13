import {
  Body,
  ConflictException,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiOperation, ApiCreatedResponse } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  CampaignService,
  createCampaignSchema,
  updateCampaignSchema,
} from '@modules/campaigns/campaigns.public';
import { AnalyticsService } from '@modules/analytics/analytics.public';
import { SubmissionService } from '@modules/submissions/submissions.public';
import { listQuerySchema } from '../dto/public-api.dto';
import { ApiKeyContext, CurrentApiKey } from '../http/api-key-context';
import { RequireScopes } from '../http/require-scopes.decorator';
import { ApiScope } from '../scopes';
import {
  PublicCampaign,
  PublicSubmission,
  toPublicCampaign,
  toPublicSubmission,
} from '../services/public-shapes';
import { CAMPAIGN_SCHEMA, listOf, REPORT_SCHEMA, SUBMISSION_SCHEMA } from './openapi-schemas';
import { ListPage, OwnedRecords, paginate } from './owned.service';
import { PublicApiController } from './public-api-controller.decorator';

type CampaignReport = Awaited<ReturnType<AnalyticsService['campaignReport']>>;

class PublicCreateCampaignDto extends createZodDto(createCampaignSchema) {}
class PublicUpdateCampaignDto extends createZodDto(updateCampaignSchema) {}
class CampaignListQueryDto extends createZodDto(
  listQuerySchema.extend({
    status: z.enum(['DRAFT', 'PUBLISHED', 'PAUSED', 'CLOSED']).optional(),
  }),
) {}
class SubmissionListQueryDto extends createZodDto(
  listQuerySchema.extend({
    status: z.enum(['PENDING', 'APPROVED', 'NEEDS_CHANGES', 'REJECTED']).optional(),
  }),
) {}

const IDEMPOTENCY_HEADER = {
  name: 'Idempotency-Key',
  required: false,
  description:
    'Any unique string (e.g. a UUID). Retrying with the same key within 24 hours returns the first response instead of creating a second campaign.',
};

@PublicApiController('campaigns', 'Campaigns')
export class PublicCampaignsController {
  constructor(
    private readonly campaigns: CampaignService,
    private readonly submissions: SubmissionService,
    private readonly analytics: AnalyticsService,
    private readonly owned: OwnedRecords,
  ) {}

  @ApiOperation({ summary: "List the organization's campaigns, newest first." })
  @ApiOkResponse({ schema: listOf(CAMPAIGN_SCHEMA) })
  @RequireScopes(ApiScope.CampaignsRead)
  @Get()
  async list(
    @CurrentApiKey() key: ApiKeyContext,
    @Query() query: CampaignListQueryDto,
  ): Promise<ListPage<PublicCampaign>> {
    const all = await this.campaigns.listForOrganization(key.organizationId, key.actingUserId);
    const filtered = query.status
      ? all.filter((campaign) => campaign.status === query.status)
      : all;
    return paginate(filtered.map(toPublicCampaign), query);
  }

  @ApiOperation({
    summary: 'Create a draft campaign.',
    description:
      'Creates a DRAFT. Publishing is not available through the API: a Cash campaign goes live once its budget is funded through hosted checkout in Zeyoo.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiCreatedResponse({ schema: CAMPAIGN_SCHEMA })
  @RequireScopes(ApiScope.CampaignsWrite)
  @Post()
  async create(
    @CurrentApiKey() key: ApiKeyContext,
    @Body() dto: PublicCreateCampaignDto,
  ): Promise<PublicCampaign> {
    const created = await this.campaigns.create(key.organizationId, key.actingUserId, dto);
    return toPublicCampaign(created);
  }

  @ApiOperation({ summary: 'Get one campaign, with its submission counts.' })
  @ApiOkResponse({ schema: CAMPAIGN_SCHEMA })
  @RequireScopes(ApiScope.CampaignsRead)
  @Get(':campaignId')
  async get(
    @CurrentApiKey() key: ApiKeyContext,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<PublicCampaign> {
    await this.owned.campaign(key.organizationId, campaignId);
    return toPublicCampaign(await this.campaigns.getById(campaignId, key.actingUserId));
  }

  @ApiOperation({
    summary: 'Edit a draft campaign. Live and closed campaigns cannot be edited here.',
  })
  @ApiOkResponse({ schema: CAMPAIGN_SCHEMA })
  @RequireScopes(ApiScope.CampaignsWrite)
  @Patch(':campaignId')
  async update(
    @CurrentApiKey() key: ApiKeyContext,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() dto: PublicUpdateCampaignDto,
  ): Promise<PublicCampaign> {
    const campaign = await this.owned.campaign(key.organizationId, campaignId);
    if (campaign.status !== 'DRAFT') {
      throw new ConflictException('Only a draft campaign can be edited through the API.');
    }
    return toPublicCampaign(await this.campaigns.update(campaignId, key.actingUserId, dto));
  }

  @ApiOperation({ summary: "List a campaign's submissions, with their posts." })
  @ApiOkResponse({ schema: listOf(SUBMISSION_SCHEMA) })
  @RequireScopes(ApiScope.SubmissionsRead)
  @Get(':campaignId/submissions')
  async submissionsOf(
    @CurrentApiKey() key: ApiKeyContext,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Query() query: SubmissionListQueryDto,
  ): Promise<ListPage<PublicSubmission>> {
    await this.owned.campaign(key.organizationId, campaignId);
    const all = await this.submissions.listForCampaign(campaignId, key.actingUserId);
    const filtered = query.status ? all.filter((item) => item.status === query.status) : all;
    return paginate(filtered.map(toPublicSubmission), query);
  }

  @ApiOperation({ summary: 'Campaign report: views, spend, and earnings of the top creators.' })
  @ApiOkResponse({ schema: REPORT_SCHEMA })
  @RequireScopes(ApiScope.AnalyticsRead)
  @Get(':campaignId/report')
  async report(
    @CurrentApiKey() key: ApiKeyContext,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignReport> {
    await this.owned.campaign(key.organizationId, campaignId);
    return this.analytics.campaignReport(campaignId, key.actingUserId);
  }
}
