// Public surface of the campaigns module. Other modules import ONLY from here.
export { CampaignsModule } from './campaigns.module';
export { CampaignService, PerksSubscriptionRequiredException } from './services/campaign.service';
export type {
  CampaignClosedListener,
  CampaignPublishedListener,
  CampaignWithBrand,
  CampaignWithCounts,
  CampaignWithPerk,
  DiscoverCampaign,
} from './services/campaign.service';
export { CLIP_PLATFORMS, isClipProgramme } from './domain/clip-programme';
export { CategoryService } from './services/category.service';
export { InvitationService } from './services/invitation.service';
export { createCampaignSchema, updateCampaignSchema } from './dto/campaign.dto';
export type { CreateCampaignDto, UpdateCampaignDto } from './dto/campaign.dto';
export { OutreachService } from './services/outreach.service';
export type { AgreedTerms } from './services/outreach.service';
