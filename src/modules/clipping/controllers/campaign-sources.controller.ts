import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { AddSourceDto, UpdateSourceDto } from '../dto/clipping.dto';
import { SourceService, SourceView } from '../services/source.service';

/** The long videos of a Clipping campaign. */
@ApiTags('clipping')
@ApiBearerAuth()
@Controller('campaigns/:campaignId/sources')
export class CampaignSourcesController {
  constructor(private readonly sources: SourceService) {}

  @Get()
  list(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<SourceView[]> {
    return this.sources.list(campaignId, principal.userId);
  }

  @RequirePermission(Permission.CampaignManage)
  @Post()
  add(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() dto: AddSourceDto,
  ): Promise<SourceView> {
    return this.sources.add(campaignId, principal.userId, dto);
  }

  @RequirePermission(Permission.CampaignManage)
  @Patch(':sourceId')
  update(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Param('sourceId', ParseUUIDPipe) sourceId: string,
    @Body() dto: UpdateSourceDto,
  ): Promise<SourceView> {
    return this.sources.update(campaignId, sourceId, principal.userId, dto);
  }

  @RequirePermission(Permission.CampaignManage)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':sourceId')
  remove(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Param('sourceId', ParseUUIDPipe) sourceId: string,
  ): Promise<void> {
    return this.sources.remove(campaignId, sourceId, principal.userId);
  }

  /** A short-lived link that saves the video. */
  @Get(':sourceId/download')
  download(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Param('sourceId', ParseUUIDPipe) sourceId: string,
  ): Promise<{ url: string }> {
    return this.sources.downloadUrl(campaignId, sourceId, principal.userId);
  }
}
