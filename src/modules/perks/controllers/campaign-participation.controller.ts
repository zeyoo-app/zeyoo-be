import {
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
import {
  CampaignParticipantsView,
  MyParticipationView,
  ParticipationService,
} from '../services/participation.service';

@ApiTags('perks')
@ApiBearerAuth()
@Controller('campaigns/:campaignId')
export class CampaignParticipationController {
  constructor(private readonly participations: ParticipationService) {}

  /** Participate (P24): holds a perk for 7 days and notifies the store. */
  @RequirePermission(Permission.CampaignApply)
  @Post('participation')
  participate(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<MyParticipationView> {
    return this.participations.participate(campaignId, principal.userId);
  }

  /** The creator's own participation (countdown, P24b). */
  @RequirePermission(Permission.CampaignApply)
  @Get('participation')
  mine(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<MyParticipationView> {
    return this.participations.getMine(campaignId, principal.userId);
  }

  /** Leaves before submitting; the spot goes back to the campaign. */
  @RequirePermission(Permission.CampaignApply)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('participation')
  leave(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<void> {
    return this.participations.leave(campaignId, principal.userId);
  }

  /** Participants with days left, and perks claimed of the quantity (P19). */
  @RequirePermission(Permission.CampaignManage)
  @Get('participants')
  participants(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignParticipantsView> {
    return this.participations.listForCampaign(campaignId, principal.userId);
  }
}
