import { ApprovalPayoutService } from './application/approval-payout.service';
import { ApprovalPayoutController } from './controllers/approval-payout.controller';
import { CommunitySubmissionsService } from './application/community-submissions.service';
import { CommunitySubmissionsController } from './controllers/community-submissions.controller';
import { Module } from '@nestjs/common';
import { CampaignsModule } from '@modules/campaigns/campaigns.public';
import { CreatorsModule } from '@modules/creators/creators.public';
import { EntitlementsModule } from '@modules/entitlements/entitlements.public';
import { FraudModule } from '@modules/fraud/fraud.public';
import { IamModule } from '@modules/iam/iam.public';
import { NotificationsModule } from '@modules/notifications/notifications.public';
import { PerksModule } from '@modules/perks/perks.public';
import { SocialModule } from '@modules/social/social.public';
import { SubmissionsModule } from '@modules/submissions/submissions.public';
import { BudgetTransferService } from './application/budget-transfer.service';
import { BudgetTransfersController } from './controllers/budget-transfers.controller';
import { EarningsSettlementService } from './application/earnings-settlement.service';
import { CampaignCloseHandler } from './application/campaign-close.handler';
import { PrizePoolService } from './application/prize-pool.service';
import { RefundService } from './application/refund.service';
import { TopUpService } from './application/top-up.service';
import { ViewSyncScheduler } from './application/view-sync.scheduler';
import { ViewTrackingService } from './application/view-tracking.service';
import { EarningsController } from './controllers/earnings.controller';
import { ViewTrackingController } from './controllers/view-tracking.controller';
import { FundingService } from './application/funding.service';
import { LedgerService } from './application/ledger.service';
import { WalletService } from './application/wallet.service';
import { WithdrawalService } from './application/withdrawal.service';
import { AdminPayoutsController } from './controllers/admin-payouts.controller';
import { FundingController } from './controllers/funding.controller';
import { WalletTopUpsController } from './controllers/wallet-top-ups.controller';
import { StripeWebhookController } from './controllers/stripe-webhook.controller';
import { WalletController } from './controllers/wallet.controller';
import { WithdrawalsController } from './controllers/withdrawals.controller';
import { KycController } from './controllers/kyc.controller';
import { KycService } from './application/kyc.service';
import { PayoutRouter } from './application/payout-router';
import { PAYOUT_PROVIDERS } from './domain/ports/payout-provider.port';
import { LocalSarPayoutProvider } from './infrastructure/payouts/local-sar-payout.provider';
import { StripePayoutProvider } from './infrastructure/payouts/stripe-payout.provider';
import { LEDGER_REPOSITORY } from './domain/ports/ledger.repository';
import { PAYMENT_GATEWAY } from './domain/ports/payment-gateway.port';
import { PrismaLedgerRepository } from './infrastructure/prisma-ledger.repository';
import { StripePaymentGateway } from './infrastructure/stripe-payment-gateway';

@Module({
  imports: [
    CampaignsModule,
    EntitlementsModule,
    CreatorsModule,
    FraudModule,
    IamModule,
    SocialModule,
    SubmissionsModule,
    NotificationsModule,
    PerksModule,
  ],
  controllers: [
    BudgetTransfersController,
    CommunitySubmissionsController,
    ApprovalPayoutController,
    FundingController,
    EarningsController,
    ViewTrackingController,
    WithdrawalsController,
    KycController,
    WalletController,
    WalletTopUpsController,
    AdminPayoutsController,
    StripeWebhookController,
  ],
  providers: [
    BudgetTransferService,
    CommunitySubmissionsService,
    ApprovalPayoutService,
    LedgerService,
    FundingService,
    EarningsSettlementService,
    RefundService,
    PrizePoolService,
    TopUpService,
    CampaignCloseHandler,
    ViewTrackingService,
    ViewSyncScheduler,
    WithdrawalService,
    WalletService,
    { provide: LEDGER_REPOSITORY, useClass: PrismaLedgerRepository },
    { provide: PAYMENT_GATEWAY, useClass: StripePaymentGateway },
    KycService,
    PayoutRouter,
    LocalSarPayoutProvider,
    StripePayoutProvider,
    // Local providers first; Stripe last takes everything they don't.
    {
      provide: PAYOUT_PROVIDERS,
      useFactory: (local: LocalSarPayoutProvider, stripe: StripePayoutProvider) => [local, stripe],
      inject: [LocalSarPayoutProvider, StripePayoutProvider],
    },
  ],
  exports: [
    ApprovalPayoutService,
    LedgerService,
    FundingService,
    WalletService,
    WithdrawalService,
    EarningsSettlementService,
    RefundService,
    KycService,
    PrizePoolService,
    ViewTrackingService,
  ],
})
export class PaymentsModule {}
