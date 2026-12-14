// Public surface of the campaigns module. Other modules import ONLY from here.
export { CampaignsModule } from './campaigns.module';
export { CampaignService, PerksSubscriptionRequiredException } from './services/campaign.service';
export type {
  CampaignWithBrand,
  CampaignWithPerk,
  DiscoverCampaign,
} from './services/campaign.service';
export { CategoryService } from './services/category.service';
export { InvitationService } from './services/invitation.service';
export { OutreachService } from './services/outreach.service';
export type { AgreedTerms } from './services/outreach.service';
