import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { Campaign } from '@prisma/client';
import { CurrentUser, Principal } from '@platform/auth';
import { parseClientLocation } from '@platform/geo';
import { Permission, RequirePermission } from '@platform/rbac';
import { DiscoverQueryDto, UpdateCampaignDto } from '../dto/campaign.dto';
import { CampaignService, DiscoverCampaign } from '../services/campaign.service';

@ApiTags('campaigns')
@ApiBearerAuth()
@Controller('campaigns')
export class CampaignsController {
  constructor(private readonly campaigns: CampaignService) {}

  // All / Cash / Perks, newest or nearest. "Nearest" needs the creator's position in
  // X-Client-Location ("<lat>,<lng>"); it is used for this request only, never stored.
  @ApiHeader({ name: 'X-Client-Location', required: false, description: '<lat>,<lng>' })
  @Get('discover')
  discover(
    @CurrentUser() principal: Principal,
    @Query() query: DiscoverQueryDto,
    @Headers('x-client-location') location?: string,
  ): Promise<DiscoverCampaign[]> {
    return this.campaigns.discoverFor(principal.userId, {
      kind: query.kind,
      sort: query.sort,
      location: parseClientLocation(location),
    });
  }

  @Get(':campaignId')
  get(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<Campaign> {
    return this.campaigns.getById(campaignId, principal.userId);
  }

  @RequirePermission(Permission.CampaignManage)
  @Patch(':campaignId')
  update(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() dto: UpdateCampaignDto,
  ): Promise<Campaign> {
    return this.campaigns.update(campaignId, principal.userId, dto);
  }

  @RequirePermission(Permission.CampaignManage)
  @HttpCode(HttpStatus.OK)
  @Post(':campaignId/publish')
  publish(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<Campaign> {
    return this.campaigns.publish(campaignId, principal.userId);
  }

  @RequirePermission(Permission.CampaignManage)
  @HttpCode(HttpStatus.OK)
  @Post(':campaignId/close')
  close(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<Campaign> {
    return this.campaigns.close(campaignId, principal.userId);
  }
}
