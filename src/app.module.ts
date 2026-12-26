import { Module } from '@nestjs/common';
import { AccountModule } from '@modules/account/account.module';
import { AuthPlatformModule } from '@platform/auth';
import { AppConfigModule } from '@platform/config/app-config.module';
import { PrismaModule } from '@platform/database/prisma.module';
import { CurrencyModule } from '@platform/currency';
import { GeoModule } from '@platform/geo';
import { HealthModule } from '@platform/health/health.module';
import { SchedulingModule } from '@platform/scheduling';
import { MailModule } from '@platform/mail';
import { SmsModule } from '@platform/sms';
import { AdminModule } from '@modules/admin/admin.public';
import { AiModule } from '@modules/ai/ai.public';
import { AnalyticsModule } from '@modules/analytics/analytics.public';
import { ApplicationsModule } from '@modules/applications/applications.public';
import { BillingModule } from '@modules/billing/billing.public';
import { ClippingModule } from '@modules/clipping/clipping.public';
import { CampaignsModule } from '@modules/campaigns/campaigns.public';
import { CreatorsModule } from '@modules/creators/creators.public';
import { DisputesModule } from '@modules/disputes/disputes.public';
import { FraudModule } from '@modules/fraud/fraud.public';
import { GamificationModule } from '@modules/gamification/gamification.public';
import { IamModule } from '@modules/iam/iam.public';
import { MediaModule } from '@modules/media/media.public';
import { NearbyModule } from '@modules/nearby/nearby.public';
import { NotificationsModule } from '@modules/notifications/notifications.public';
import { PaymentsModule } from '@modules/payments/payments.public';
import { PerksModule } from '@modules/perks/perks.public';
import { PublicApiModule } from '@modules/public-api/public-api.public';
import { SocialModule } from '@modules/social/social.public';
import { SubmissionsModule } from '@modules/submissions/submissions.public';

@Module({
  imports: [
    AppConfigModule,
    PrismaModule,
    AuthPlatformModule,
    MailModule,
    SmsModule,
    GeoModule,
    CurrencyModule,
    SchedulingModule,
    HealthModule,
    IamModule,
    CampaignsModule,
    CreatorsModule,
    ApplicationsModule,
    SubmissionsModule,
    PaymentsModule,
    PerksModule,
    NearbyModule,
    ClippingModule,
    GamificationModule,
    AccountModule,
    BillingModule,
    NotificationsModule,
    SocialModule,
    MediaModule,
    FraudModule,
    AnalyticsModule,
    DisputesModule,
    AdminModule,
    AiModule,
    PublicApiModule,
  ],
})
export class AppModule {}
