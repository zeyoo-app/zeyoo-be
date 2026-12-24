import { Module } from '@nestjs/common';
import { CampaignsModule } from '@modules/campaigns/campaigns.public';
import { CreatorsModule } from '@modules/creators/creators.public';
import { IamModule } from '@modules/iam/iam.public';
import { NotificationsModule } from '@modules/notifications/notifications.public';
import { PaymentsModule } from '@modules/payments/payments.public';
import { SubmissionsModule } from '@modules/submissions/submissions.public';
import { AdminGamificationController } from './controllers/admin-gamification.controller';
import { CampaignChallengeController } from './controllers/campaign-challenge.controller';
import { CreatorProgressController } from './controllers/creator-progress.controller';
import { AchievementsService } from './services/achievements.service';
import { ChallengeService } from './services/challenge.service';
import { CreatorCardsService } from './services/creator-cards.service';
import { GamificationScheduler } from './services/gamification.scheduler';
import { LeaderboardService } from './services/leaderboard.service';
import { ScoringService } from './services/scoring.service';

@Module({
  imports: [
    CampaignsModule,
    CreatorsModule,
    IamModule,
    NotificationsModule,
    PaymentsModule,
    SubmissionsModule,
  ],
  controllers: [
    CreatorProgressController,
    CampaignChallengeController,
    AdminGamificationController,
  ],
  providers: [
    ScoringService,
    CreatorCardsService,
    LeaderboardService,
    ChallengeService,
    AchievementsService,
    GamificationScheduler,
  ],
  exports: [AchievementsService],
})
export class GamificationModule {}
