import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { JoinCheckDto, ReplacePlacesDto } from '../dto/nearby.dto';
import { CampaignPlacesView, JoinCheckResult, NearbyService } from '../services/nearby.service';

@ApiTags('nearby')
@ApiBearerAuth()
@Controller('campaigns/:campaignId')
export class CampaignPlacesController {
  constructor(private readonly nearby: NearbyService) {}

  /** Where the campaign happens, and for Local-only ones whether the creator is in the area. */
  @Get('places')
  list(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignPlacesView> {
    return this.nearby.listPlaces(campaignId, principal.userId);
  }

  /** Replaces the campaign's places (up to 20), each with a 1–50 km radius. */
  @RequirePermission(Permission.CampaignManage)
  @Put('places')
  replace(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() dto: ReplacePlacesDto,
  ): Promise<CampaignPlacesView> {
    return this.nearby.replacePlaces(campaignId, principal.userId, dto);
  }

  /**
   * Checks a fresh coarse location before joining a Local-only campaign. At most 5
   * failed checks a day; a passed check lets the creator join for 15 minutes.
   */
  @RequirePermission(Permission.CampaignApply)
  @HttpCode(HttpStatus.OK)
  @Post('local-check')
  check(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() dto: JoinCheckDto,
  ): Promise<JoinCheckResult> {
    return this.nearby.joinCheck(campaignId, principal.userId, dto);
  }
}
