import { Module } from '@nestjs/common';
import { CampaignsModule } from '@modules/campaigns/campaigns.public';
import { CreatorsModule } from '@modules/creators/creators.public';
import { IamModule } from '@modules/iam/iam.public';
import { NearbyModule } from '@modules/nearby/nearby.public';
import { NotificationsModule } from '@modules/notifications/notifications.public';
import { SocialModule } from '@modules/social/social.public';
import { SubmissionsModule } from '@modules/submissions/submissions.public';
import { CampaignParticipationController } from './controllers/campaign-participation.controller';
import { MyPerksController } from './controllers/my-perks.controller';
import { OrgPerksController } from './controllers/org-perks.controller';
import { ParticipationService } from './services/participation.service';
import { PerksScheduler } from './services/perks.scheduler';
import { PerksSummaryService } from './services/perks-summary.service';
import { VoucherService } from './services/voucher.service';

@Module({
  imports: [
    CampaignsModule,
    CreatorsModule,
    IamModule,
    NearbyModule,
    NotificationsModule,
    SocialModule,
    SubmissionsModule,
  ],
  controllers: [CampaignParticipationController, MyPerksController, OrgPerksController],
  providers: [ParticipationService, VoucherService, PerksSummaryService, PerksScheduler],
  exports: [ParticipationService, VoucherService],
})
export class PerksModule {}
