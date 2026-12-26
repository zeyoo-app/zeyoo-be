import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { MediaAsset } from '@prisma/client';
import { CurrentUser, Principal } from '@platform/auth';
import { RegisterAssetDto } from '../dto/media.dto';
import { MediaService } from '../services/media.service';

@ApiTags('media')
@ApiBearerAuth()
@Controller('media/assets')
export class MediaAssetsController {
  constructor(private readonly media: MediaService) {}

  @Post()
  register(
    @CurrentUser() principal: Principal,
    @Body() dto: RegisterAssetDto,
  ): Promise<MediaAsset> {
    return this.media.registerAsset(principal.userId, dto);
  }

  @Get(':assetId')
  get(
    @CurrentUser() principal: Principal,
    @Param('assetId', ParseUUIDPipe) assetId: string,
  ): Promise<MediaAsset> {
    return this.media.getOwned(principal.userId, assetId);
  }
}
