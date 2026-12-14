import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { RespondToOfferDto } from '../dto/outreach.dto';
import { OutreachQuota, OutreachService, OutreachThread } from '../services/outreach.service';

/** The brand's side of outreach on one campaign: threads, follow-ups and offer answers. */
@ApiTags('outreach')
@ApiBearerAuth()
@Controller()
export class CampaignOutreachController {
  constructor(private readonly outreach: OutreachService) {}

  @Get('campaigns/:campaignId/outreach')
  list(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<OutreachThread[]> {
    return this.outreach.listForCampaign(campaignId, principal.userId);
  }

  @Get('campaigns/:campaignId/outreach/:invitationId')
  get(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
  ): Promise<OutreachThread> {
    return this.outreach.getForBrand(campaignId, invitationId, principal.userId);
  }

  @RequirePermission(Permission.CampaignManage)
  @Post('campaigns/:campaignId/outreach/:invitationId/follow-up')
  followUp(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
  ): Promise<OutreachThread> {
    return this.outreach.followUp(campaignId, invitationId, principal.userId);
  }

  @RequirePermission(Permission.CampaignManage)
  @Post('campaigns/:campaignId/outreach/:invitationId/offers/:offerId/respond')
  respond(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
    @Param('offerId', ParseUUIDPipe) offerId: string,
    @Body() dto: RespondToOfferDto,
  ): Promise<OutreachThread> {
    return this.outreach.respondAsBrand(campaignId, invitationId, offerId, principal.userId, dto);
  }

  @Get('organizations/:organizationId/outreach/quota')
  quota(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<OutreachQuota> {
    return this.outreach.quota(organizationId, principal.userId);
  }
}
