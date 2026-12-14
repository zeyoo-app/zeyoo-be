import { Module } from '@nestjs/common';
import { CreatorsModule } from '@modules/creators/creators.public';
import { EntitlementsModule } from '@modules/entitlements/entitlements.public';
import { IamModule } from '@modules/iam/iam.public';
import { NotificationsModule } from '@modules/notifications/notifications.public';
import { AdminOutreachController } from './controllers/admin-outreach.controller';
import { CampaignOutreachController } from './controllers/campaign-outreach.controller';
import { MyOutreachController } from './controllers/my-outreach.controller';
import { OfferExpiryScheduler } from './jobs/offer-expiry.scheduler';
import { OutreachPreferenceService } from './services/outreach-preference.service';
import { OutreachService } from './services/outreach.service';
import { CampaignInvitationsController } from './controllers/campaign-invitations.controller';
import { MyInvitationsController } from './controllers/my-invitations.controller';
import { CampaignsController } from './controllers/campaigns.controller';
import { CategoriesController } from './controllers/categories.controller';
import { OrgCampaignsController } from './controllers/org-campaigns.controller';
import { CampaignService } from './services/campaign.service';
import { CategoryService } from './services/category.service';
import { InvitationService } from './services/invitation.service';

@Module({
  imports: [CreatorsModule, EntitlementsModule, IamModule, NotificationsModule],
  controllers: [
    OrgCampaignsController,
    CampaignsController,
    CampaignInvitationsController,
    MyInvitationsController,
    CategoriesController,
    CampaignOutreachController,
    MyOutreachController,
    AdminOutreachController,
  ],
  providers: [
    CampaignService,
    CategoryService,
    InvitationService,
    OutreachService,
    OutreachPreferenceService,
    OfferExpiryScheduler,
  ],
  exports: [CampaignService, InvitationService, CategoryService, OutreachService],
})
export class CampaignsModule {}
