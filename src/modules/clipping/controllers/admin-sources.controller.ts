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
import { Permission, RequirePermission } from '@platform/rbac';
import { BlockSourceDto } from '../dto/clipping.dto';
import { AdminSourceView, SourceService, SourceView } from '../services/source.service';

/** Staff take a source video out of use, or put it back. */
@ApiTags('admin')
@ApiBearerAuth()
@RequirePermission(Permission.AdminAccess, Permission.AdminCampaigns)
@Controller('admin')
export class AdminSourcesController {
  constructor(private readonly sources: SourceService) {}

  @Get('campaigns/:campaignId/sources')
  list(@Param('campaignId', ParseUUIDPipe) campaignId: string): Promise<AdminSourceView[]> {
    return this.sources.listForStaff(campaignId);
  }

  @HttpCode(HttpStatus.OK)
  @Post('sources/:sourceId/block')
  block(
    @Param('sourceId', ParseUUIDPipe) sourceId: string,
    @Body() dto: BlockSourceDto,
  ): Promise<SourceView> {
    return this.sources.setBlocked(sourceId, dto.reason);
  }

  @Delete('sources/:sourceId/block')
  unblock(@Param('sourceId', ParseUUIDPipe) sourceId: string): Promise<SourceView> {
    return this.sources.setBlocked(sourceId, null);
  }
}
