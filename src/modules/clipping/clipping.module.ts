import { Module } from '@nestjs/common';
import { AiModule } from '@modules/ai/ai.public';
import { ApplicationsModule } from '@modules/applications/applications.public';
import { CampaignsModule } from '@modules/campaigns/campaigns.public';
import { CreatorsModule } from '@modules/creators/creators.public';
import { EntitlementsModule } from '@modules/entitlements/entitlements.public';
import { FraudModule } from '@modules/fraud/fraud.public';
import { IamModule } from '@modules/iam/iam.public';
import { MediaModule } from '@modules/media/media.public';
import { NotificationsModule } from '@modules/notifications/notifications.public';
import { PaymentsModule } from '@modules/payments/payments.public';
import { SocialModule } from '@modules/social/social.public';
import { SubmissionsModule } from '@modules/submissions/submissions.public';
import { AdminSourcesController } from './controllers/admin-sources.controller';
import { CampaignSourcesController } from './controllers/campaign-sources.controller';
import { ClipProgrammeController } from './controllers/clip-programme.controller';
import { ClipsController } from './controllers/clips.controller';
import { ClipCheckService } from './services/clip-check.service';
import { ClipService } from './services/clip.service';
import { ClippingScheduler } from './services/clipping.scheduler';
import { FindClipsService } from './services/find-clips.service';
import { LicenceService } from './services/licence.service';
import { ProgrammeService } from './services/programme.service';
import { SourceService } from './services/source.service';

@Module({
  imports: [
    AiModule,
    ApplicationsModule,
    CampaignsModule,
    CreatorsModule,
    EntitlementsModule,
    FraudModule,
    IamModule,
    MediaModule,
    NotificationsModule,
    PaymentsModule,
    SocialModule,
    SubmissionsModule,
  ],
  controllers: [
    AdminSourcesController,
    CampaignSourcesController,
    ClipProgrammeController,
    ClipsController,
  ],
  providers: [
    ClipCheckService,
    ClipService,
    ClippingScheduler,
    FindClipsService,
    LicenceService,
    ProgrammeService,
    SourceService,
  ],
  exports: [ClipService],
})
export class ClippingModule {}
