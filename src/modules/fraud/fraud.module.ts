import { Module } from '@nestjs/common';
import { CampaignsModule } from '@modules/campaigns/campaigns.public';
import { CreatorsModule } from '@modules/creators/creators.public';
import { IamModule } from '@modules/iam/iam.public';
import { NotificationsModule } from '@modules/notifications/notifications.public';
import { SocialModule } from '@modules/social/social.public';
import { SubmissionsModule } from '@modules/submissions/submissions.public';
import { AdminFraudController } from './controllers/admin-fraud.controller';
import { CampaignFraudController } from './controllers/campaign-fraud.controller';
import { FraudCasesController } from './controllers/fraud-cases.controller';
import { FraudService } from './services/fraud.service';
import { RiskMonitorService } from './services/risk-monitor.service';

@Module({
  imports: [
    CampaignsModule,
    CreatorsModule,
    IamModule,
    NotificationsModule,
    SocialModule,
    SubmissionsModule,
  ],
  controllers: [CampaignFraudController, FraudCasesController, AdminFraudController],
  providers: [FraudService, RiskMonitorService],
  exports: [FraudService, RiskMonitorService],
})
export class FraudModule {}
