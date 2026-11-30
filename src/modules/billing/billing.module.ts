import { Module } from '@nestjs/common';
import { CampaignsModule } from '@modules/campaigns/campaigns.public';
import { EntitlementsModule } from '@modules/entitlements/entitlements.public';
import { IamModule } from '@modules/iam/iam.public';
import { NotificationsModule } from '@modules/notifications/notifications.public';
import { PaymentsModule } from '@modules/payments/payments.public';
import { BillingWebhookController } from './controllers/billing-webhook.controller';
import { OrgSubscriptionController } from './controllers/org-subscription.controller';
import { PerkPublishController } from './controllers/perk-publish.controller';
import { PlansController } from './controllers/plans.controller';
import { StripeBillingGateway } from './infrastructure/stripe-billing-gateway';
import { BILLING_GATEWAY } from './ports/billing-gateway.port';
import { BillingService } from './services/billing.service';

@Module({
  imports: [CampaignsModule, EntitlementsModule, IamModule, NotificationsModule, PaymentsModule],
  controllers: [
    PlansController,
    OrgSubscriptionController,
    PerkPublishController,
    BillingWebhookController,
  ],
  providers: [BillingService, { provide: BILLING_GATEWAY, useClass: StripeBillingGateway }],
  exports: [BillingService],
})
export class BillingModule {}
