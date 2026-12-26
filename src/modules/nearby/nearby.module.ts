import { Module } from '@nestjs/common';
import { CampaignsModule } from '@modules/campaigns/campaigns.public';
import { IamModule } from '@modules/iam/iam.public';
import { NotificationsModule } from '@modules/notifications/notifications.public';
import { CampaignPlacesController } from './controllers/campaign-places.controller';
import { MyLocationController } from './controllers/my-location.controller';
import { AreaSearchService } from './services/area-search.service';
import { NearbyScheduler } from './services/nearby.scheduler';
import { NearbyService } from './services/nearby.service';

@Module({
  imports: [CampaignsModule, IamModule, NotificationsModule],
  controllers: [MyLocationController, CampaignPlacesController],
  providers: [NearbyService, AreaSearchService, NearbyScheduler],
  exports: [NearbyService],
})
export class NearbyModule {}
