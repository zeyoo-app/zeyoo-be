import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { InviteCreatorDto } from '../dto/invitation.dto';
import { InvitationService, InvitationWithCreator } from '../services/invitation.service';
import { OutreachInviteResult, OutreachService } from '../services/outreach.service';

@ApiTags('campaign-invitations')
@ApiBearerAuth()
@Controller('campaigns/:campaignId/invitations')
export class CampaignInvitationsController {
  constructor(
    private readonly invitations: InvitationService,
    private readonly outreach: OutreachService,
  ) {}

  @RequirePermission(Permission.CampaignManage)
  @Post()
  invite(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() dto: InviteCreatorDto,
  ): Promise<OutreachInviteResult> {
    // Creators on Zeyoo get the templated outreach invitation; others one email invite.
    return this.outreach.invite(campaignId, principal.userId, dto);
  }

  @Get()
  list(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<InvitationWithCreator[]> {
    return this.invitations.listForCampaign(campaignId, principal.userId);
  }

  @RequirePermission(Permission.CampaignManage)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':invitationId')
  revoke(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
  ): Promise<void> {
    return this.invitations.revoke(campaignId, principal.userId, invitationId);
  }
}
