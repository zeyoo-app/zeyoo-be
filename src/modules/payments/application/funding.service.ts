import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Campaign } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { CurrencyPolicy } from '@platform/currency';
import { PrismaService } from '@platform/database/prisma.service';
import { Env } from '@platform/config/env.schema';
import { AppPaths, appUrl, returnUrl, type ReturnClient } from '@platform/links';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { EntitlementsService } from '@modules/entitlements/entitlements.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { Money } from '../domain/money';
import { PAYMENT_GATEWAY, PaymentGatewayPort } from '../domain/ports/payment-gateway.port';
import { KeyedLock } from './keyed-lock';
import { LedgerService } from './ledger.service';

export interface FundingStatus {
  fundingId: string;
  amountMinor: number;
  /** Prize money for the campaign's challenge, paid with the budget; 0 without one. */
  prizePoolMinor: number;
  /** Platform fee paid on top of the budget and the prize pool. */
  feeMinor: number;
  currencyCode: string;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
}

export interface FundingQuote {
  budgetMinor: number;
  /** Prize money for the campaign's challenge; 0 without one. */
  prizePoolMinor: number;
  /** Zeyoo's fee on the budget and the prize pool. */
  feeMinor: number;
  feeBps: number;
  /** Budget, prize pool and fee: what the company pays. */
  totalMinor: number;
  currencyCode: string;
}

export interface FundingCreated extends FundingStatus {
  /** Stripe's hosted payment page; null when the payment was settled without it. */
  checkoutUrl: string | null;
}

@Injectable()
export class FundingService {
  private readonly walletLock = new KeyedLock();

  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly ledger: LedgerService,
    private readonly entitlements: EntitlementsService,
    private readonly config: ConfigService<Env, true>,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGatewayPort,
    private readonly currencies: CurrencyPolicy,
  ) {}

  async createForCampaign(
    campaignId: string,
    requesterId: string,
    amountMinor: number,
    client: 'web' | 'app',
  ): Promise<FundingCreated> {
    if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
      throw new BadRequestException('Funding amount must be a positive integer.');
    }
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    assertCashCampaign(campaign.kind);
    this.assertCurrencyAccepted(campaign.currencyCode);

    const plan = await this.entitlements.forOrganization(campaign.organizationId);
    const prizePoolMinor = await this.prizePoolDueMinor(campaign);
    const feeMinor = EntitlementsService.feeMinor(amountMinor + prizePoolMinor, plan.cashFeeBps);

    const bypassStripe = this.config.get('PAYMENTS_BYPASS_STRIPE', { infer: true });
    const checkout = bypassStripe
      ? { reference: `bypass_${randomUUID()}`, url: null }
      : await this.gateway.createFundingCheckout({
          amountMinor,
          prizePoolMinor,
          feeMinor,
          feeLabel: `Zeyoo fee (${plan.cashFeeBps / 100}%)`,
          currencyCode: campaign.currencyCode,
          title: `Fund campaign: ${campaign.title}`,
          successUrl: this.returnUrl(campaignId, client, 'paid'),
          cancelUrl: this.returnUrl(campaignId, client, 'cancelled'),
          metadata: { campaignId },
        });
    const funding = await this.prisma.campaignFunding.create({
      data: {
        campaignId,
        organizationId: campaign.organizationId,
        amount: amountMinor,
        prizePoolAmount: prizePoolMinor,
        feeAmount: feeMinor,
        currencyCode: campaign.currencyCode,
        stripePaymentIntentId: checkout.reference,
      },
      select: { id: true },
    });
    if (bypassStripe) {
      await this.markSucceeded(checkout.reference);
    }
    return {
      fundingId: funding.id,
      checkoutUrl: checkout.url,
      amountMinor,
      prizePoolMinor,
      feeMinor,
      currencyCode: campaign.currencyCode,
      status: bypassStripe ? 'SUCCEEDED' : 'PENDING',
    };
  }

  /**
   * Pays a Cash campaign's budget (plus Zeyoo's fee) from the brand's wallet instead of a
   * card. Settles at once: the funding is recorded as succeeded, so the campaign can be
   * published straight away.
   */
  async fundFromWallet(
    campaignId: string,
    requesterId: string,
    amountMinor: number,
  ): Promise<FundingCreated> {
    if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
      throw new BadRequestException('Funding amount must be a positive integer.');
    }
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    assertCashCampaign(campaign.kind);
    this.assertCurrencyAccepted(campaign.currencyCode);
    const currency = campaign.currencyCode;
    const plan = await this.entitlements.forOrganization(campaign.organizationId);

    return this.walletLock.run(campaign.organizationId, async () => {
      const prizePoolMinor = await this.prizePoolDueMinor(campaign);
      const feeMinor = EntitlementsService.feeMinor(amountMinor + prizePoolMinor, plan.cashFeeBps);
      const budgetFeeMinor = EntitlementsService.feeMinor(amountMinor, plan.cashFeeBps);
      const balance = await this.ledger.walletBalanceMinor(campaign.organizationId, currency);
      if (balance < amountMinor + prizePoolMinor + feeMinor) {
        throw new ConflictException(
          'Your wallet balance does not cover this budget and the Zeyoo fee. Add funds or pay by card.',
        );
      }
      const funding = await this.prisma.campaignFunding.create({
        data: {
          campaignId,
          organizationId: campaign.organizationId,
          amount: amountMinor,
          prizePoolAmount: prizePoolMinor,
          feeAmount: feeMinor,
          currencyCode: currency,
          status: 'SUCCEEDED',
          stripePaymentIntentId: `wallet_${randomUUID()}`,
        },
        select: { id: true },
      });
      await this.ledger.recordWalletFunding(
        campaign.organizationId,
        Money.of(amountMinor, currency),
        Money.of(budgetFeeMinor, currency),
        funding.id,
      );
      if (prizePoolMinor > 0) {
        await this.ledger.recordPrizePoolFromWallet(
          campaign.organizationId,
          campaignId,
          Money.of(prizePoolMinor, currency),
          Money.of(feeMinor - budgetFeeMinor, currency),
          funding.id,
        );
      }
      return {
        fundingId: funding.id,
        checkoutUrl: null,
        amountMinor,
        prizePoolMinor,
        feeMinor,
        currencyCode: currency,
        status: 'SUCCEEDED' as const,
      };
    });
  }

  /**
   * What funding the campaign's budget costs: the budget, Zeyoo's fee on it, and the
   * total due (Fund Campaign screen). Only Cash campaigns have a budget.
   */
  async quote(campaignId: string, requesterId: string): Promise<FundingQuote> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    assertCashCampaign(campaign.kind);
    const plan = await this.entitlements.forOrganization(campaign.organizationId);
    const budgetMinor = campaign.budgetAmount ?? 0;
    const prizePoolMinor = await this.prizePoolDueMinor(campaign);
    const feeMinor = EntitlementsService.feeMinor(budgetMinor + prizePoolMinor, plan.cashFeeBps);
    return {
      budgetMinor,
      prizePoolMinor,
      feeMinor,
      feeBps: plan.cashFeeBps,
      totalMinor: budgetMinor + prizePoolMinor + feeMinor,
      currencyCode: campaign.currencyCode,
    };
  }

  async latestForCampaign(campaignId: string, requesterId: string): Promise<FundingStatus | null> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    const latest = await this.prisma.campaignFunding.findFirst({
      where: { campaignId },
      orderBy: { createdAt: 'desc' },
    });
    return latest
      ? {
          fundingId: latest.id,
          amountMinor: latest.amount,
          prizePoolMinor: latest.prizePoolAmount,
          feeMinor: latest.feeAmount,
          currencyCode: latest.currencyCode,
          status: latest.status,
        }
      : null;
  }

  async markSucceeded(reference: string): Promise<void> {
    const transitioned = await this.prisma.campaignFunding.updateMany({
      where: { stripePaymentIntentId: reference, status: 'PENDING' },
      data: { status: 'SUCCEEDED' },
    });
    if (transitioned.count === 0) {
      return;
    }
    const funding = await this.prisma.campaignFunding.findUniqueOrThrow({
      where: { stripePaymentIntentId: reference },
    });
    await this.ledger.recordFunding(
      funding.organizationId,
      Money.of(funding.amount, funding.currencyCode),
      funding.id,
    );
    if (funding.prizePoolAmount > 0) {
      await this.ledger.recordPrizePoolByCard(
        funding.campaignId,
        Money.of(funding.prizePoolAmount, funding.currencyCode),
        funding.id,
      );
    }
  }

  async markFailed(reference: string): Promise<void> {
    await this.prisma.campaignFunding.updateMany({
      where: { stripePaymentIntentId: reference, status: 'PENDING' },
      data: { status: 'FAILED' },
    });
  }

  /** What the campaign has been paid, less any budget refunded to the brand. */
  async totalSucceededMinor(campaignId: string): Promise<number> {
    const [funded, refunded] = await Promise.all([
      this.prisma.campaignFunding.aggregate({
        _sum: { amount: true },
        where: { campaignId, status: 'SUCCEEDED' },
      }),
      this.prisma.campaignRefund.aggregate({
        _sum: { amount: true },
        where: { campaignId, status: { in: ['PENDING', 'SUCCEEDED'] } },
      }),
    ]);
    return (funded._sum.amount ?? 0) - (refunded._sum.amount ?? 0);
  }

  /** Prize money the campaign's challenge still needs paid in. */
  private async prizePoolDueMinor(campaign: Campaign): Promise<number> {
    if (!campaign.prizePoolAmount) return 0;
    const paid = await this.prisma.campaignFunding.aggregate({
      _sum: { prizePoolAmount: true },
      where: { campaignId: campaign.id, status: 'SUCCEEDED' },
    });
    return Math.max(0, campaign.prizePoolAmount - (paid._sum.prizePoolAmount ?? 0));
  }

  /** A campaign in a currency Zeyoo no longer works in cannot take new money. */
  private assertCurrencyAccepted(currencyCode: string): void {
    if (!this.currencies.isSupported(currencyCode)) {
      throw new ConflictException(
        `Zeyoo takes payments in ${this.currencies.supported.join(', ')}. Change this campaign's currency before funding it.`,
      );
    }
  }

  /**
   * The web app waits on /funding/return, which publishes the campaign once paid. The
   * mobile app does that itself while Stripe is open, so it is just handed the campaign.
   */
  private returnUrl(
    campaignId: string,
    client: ReturnClient,
    outcome: 'paid' | 'cancelled',
  ): string {
    const base = this.config.get('APP_WEB_URL', { infer: true });
    return client === 'app'
      ? returnUrl(base, `${AppPaths.brandCampaign(campaignId)}?funding=${outcome}`, 'app')
      : appUrl(base, `/funding/return?campaignId=${campaignId}&client=web&outcome=${outcome}`);
  }
}

/** Perk campaigns have no budget: their reward is the in-store perk. */
function assertCashCampaign(kind: string): void {
  if (kind !== 'CASH') {
    throw new ConflictException('Perk campaigns have no budget to fund.');
  }
}
