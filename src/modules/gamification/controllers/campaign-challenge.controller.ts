import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { CampaignChallengeDto } from '../dto/gamification.dto';
import { ChallengeService, ChallengeView } from '../services/challenge.service';

export interface CampaignChallengeView {
  /** Null when the campaign has no challenge. */
  challenge: ChallengeView | null;
}

@ApiTags('gamification')
@ApiBearerAuth()
@Controller('campaigns/:campaignId/challenge')
export class CampaignChallengeController {
  constructor(private readonly challenges: ChallengeService) {}

  /** The campaign's challenge and its live board, for anyone who can see the campaign. */
  @Get()
  async get(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignChallengeView> {
    return { challenge: await this.challenges.getForCampaign(campaignId, principal.userId) };
  }

  /** Adds or changes the challenge while the Cash campaign is an unpaid draft. */
  @RequirePermission(Permission.CampaignManage)
  @Put()
  async save(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() dto: CampaignChallengeDto,
  ): Promise<CampaignChallengeView> {
    return { challenge: await this.challenges.saveForCampaign(campaignId, principal.userId, dto) };
  }

  @RequirePermission(Permission.CampaignManage)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete()
  remove(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<void> {
    return this.challenges.removeFromCampaign(campaignId, principal.userId);
  }
}
