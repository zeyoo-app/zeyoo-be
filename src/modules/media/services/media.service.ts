import { Injectable, NotFoundException } from '@nestjs/common';
import { MediaAsset } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { RegisterAssetDto } from '../dto/media.dto';

@Injectable()
export class MediaService {
  constructor(private readonly prisma: PrismaService) {}

  registerAsset(ownerUserId: string, dto: RegisterAssetDto): Promise<MediaAsset> {
    return this.prisma.mediaAsset.create({ data: { ownerUserId, ...dto } });
  }

  listOwn(ownerUserId: string): Promise<MediaAsset[]> {
    return this.prisma.mediaAsset.findMany({
      where: { ownerUserId },
      orderBy: { createdAt: 'desc' },
    });
  }

  getOwned(ownerUserId: string, assetId: string): Promise<MediaAsset> {
    return this.requireOwnedAsset(ownerUserId, assetId);
  }

  private async requireOwnedAsset(
    ownerUserId: string,
    assetId: string,
  ): Promise<MediaAsset> {
    const asset = await this.prisma.mediaAsset.findUnique({ where: { id: assetId } });
    if (!asset || asset.ownerUserId !== ownerUserId) {
      throw new NotFoundException('Media asset not found.');
    }
    return asset;
  }
}
