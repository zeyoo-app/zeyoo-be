import { Module } from '@nestjs/common';
import { AdminSettingsController } from './controllers/admin-settings.controller';
import { EntitlementsService } from './services/entitlements.service';
import { PlatformSettingsService } from './services/platform-settings.service';

@Module({
  controllers: [AdminSettingsController],
  providers: [EntitlementsService, PlatformSettingsService],
  exports: [EntitlementsService, PlatformSettingsService],
})
export class EntitlementsModule {}
