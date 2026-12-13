import { Module } from '@nestjs/common';
import { ApplicationsModule } from '@modules/applications/applications.public';
import { CampaignsModule } from '@modules/campaigns/campaigns.public';
import { CreatorsModule } from '@modules/creators/creators.public';
import { IamModule } from '@modules/iam/iam.public';
import { PaymentsModule } from '@modules/payments/payments.public';
import { SocialModule } from '@modules/social/social.public';
import { SubmissionsModule } from '@modules/submissions/submissions.public';
import { CampaignReportController } from './controllers/campaign-report.controller';
import { OrganizationPerformanceController } from './controllers/organization-performance.controller';
import { AnalyticsService } from './services/analytics.service';

@Module({
  imports: [
    CampaignsModule,
    CreatorsModule,
    IamModule,
    ApplicationsModule,
    SubmissionsModule,
    PaymentsModule,
    SocialModule,
  ],
  controllers: [CampaignReportController, OrganizationPerformanceController],
  providers: [AnalyticsService],
  exports: [AnalyticsService],
})
export class AnalyticsModule {}
