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
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { CutClipDto, EditClipDto, FindClipsDto, ListClipsQueryDto } from '../dto/clipping.dto';
import { ClipService, ClipView } from '../services/clip.service';
import { ClipProjectView, FindClipsService } from '../services/find-clips.service';

/** The clip maker: cut by hand or let Zeyoo find clips, then edit and export. */
@ApiTags('clipping')
@ApiBearerAuth()
@RequirePermission(Permission.ContentSubmit)
@Controller()
export class ClipsController {
  constructor(
    private readonly clips: ClipService,
    private readonly findClips: FindClipsService,
  ) {}

  @Post('sources/:sourceId/clips')
  cut(
    @CurrentUser() principal: Principal,
    @Param('sourceId', ParseUUIDPipe) sourceId: string,
    @Body() dto: CutClipDto,
  ): Promise<ClipView> {
    return this.clips.cut(sourceId, principal.userId, dto);
  }

  @HttpCode(HttpStatus.ACCEPTED)
  @Post('sources/:sourceId/find-clips')
  find(
    @CurrentUser() principal: Principal,
    @Param('sourceId', ParseUUIDPipe) sourceId: string,
    @Body() dto: FindClipsDto,
  ): Promise<ClipProjectView> {
    return this.findClips.start(sourceId, principal.userId, dto.language);
  }

  @Get('clip-projects/:projectId')
  project(
    @CurrentUser() principal: Principal,
    @Param('projectId', ParseUUIDPipe) projectId: string,
  ): Promise<ClipProjectView> {
    return this.findClips.get(projectId, principal.userId);
  }

  @Get('me/clips')
  list(
    @CurrentUser() principal: Principal,
    @Query() query: ListClipsQueryDto,
  ): Promise<ClipView[]> {
    return this.clips.list(principal.userId, query.campaignId);
  }

  @Get('clips/:clipId')
  get(
    @CurrentUser() principal: Principal,
    @Param('clipId', ParseUUIDPipe) clipId: string,
  ): Promise<ClipView> {
    return this.clips.get(clipId, principal.userId);
  }

  @Patch('clips/:clipId')
  edit(
    @CurrentUser() principal: Principal,
    @Param('clipId', ParseUUIDPipe) clipId: string,
    @Body() dto: EditClipDto,
  ): Promise<ClipView> {
    return this.clips.edit(clipId, principal.userId, dto);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('clips/:clipId')
  remove(
    @CurrentUser() principal: Principal,
    @Param('clipId', ParseUUIDPipe) clipId: string,
  ): Promise<void> {
    return this.clips.remove(clipId, principal.userId);
  }

  @HttpCode(HttpStatus.ACCEPTED)
  @Post('clips/:clipId/export')
  export(
    @CurrentUser() principal: Principal,
    @Param('clipId', ParseUUIDPipe) clipId: string,
  ): Promise<ClipView> {
    return this.clips.export(clipId, principal.userId);
  }

  /** A short-lived link that saves the exported clip. */
  @Get('clips/:clipId/download')
  download(
    @CurrentUser() principal: Principal,
    @Param('clipId', ParseUUIDPipe) clipId: string,
  ): Promise<{ url: string }> {
    return this.clips.downloadUrl(clipId, principal.userId);
  }
}
