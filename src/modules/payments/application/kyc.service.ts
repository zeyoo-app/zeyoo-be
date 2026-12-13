import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CreatorKyc, IdDocumentType, WithdrawalSpeed } from '@prisma/client';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';
import { CreatorProfileService } from '@modules/creators/creators.public';
import { FraudService } from '@modules/fraud/fraud.public';
import { UserService } from '@modules/iam/iam.public';
import { SubmissionService } from '@modules/submissions/submissions.public';
import {
  KycConfig,
  KycFacts,
  KycLimits,
  KycOverride,
  KycRequirement,
  KycTier,
  TIER1_REQUIREMENTS,
  TIER2_REQUIREMENTS,
  computeTier,
  fromSarMinor,
  instantFeeMinor,
  limitsFor,
  missingForNextTier,
  parseRates,
  requirementMet,
  toSarMinor,
} from '../domain/kyc-policy';
import { PAYMENT_GATEWAY, PaymentGatewayPort } from '../domain/ports/payment-gateway.port';

const DAY_MS = 24 * 60 * 60 * 1000;
const SAR_MINOR = 100;
// Withdrawals that count against limits: everything not rejected.
const COUNTED_STATUSES = ['REQUESTED', 'HELD', 'PAID'] as const;

interface MoneyView {
  amountMinor: number;
  currencyCode: string;
}

export interface KycRequirementView {
  key: KycRequirement;
  /** The tier this requirement belongs to (first needed at). */
  tier: 1 | 2;
  met: boolean;
}

export interface KycStatusView {
  tier: KycTier;
  nextTier: 1 | 2 | null;
  missingForNextTier: KycRequirement[];
  requirements: KycRequirementView[];
  canWithdraw: boolean;
  instantAllowed: boolean;
  overridden: boolean;
  /** The currency the amounts below are shown in (the creator's wallet currency). */
  currencyCode: string;
  monthlyLimit: MoneyView;
  monthlyUsed: MoneyView;
  monthlyRemaining: MoneyView;
  instantDailyLimit: MoneyView;
  instantUsedToday: MoneyView;
  instantRemainingToday: MoneyView;
  instantFee: { bps: number; minimum: MoneyView };
  accountAgeDays: number;
  requiredAccountDays: number;
  approvedSubmissions: number;
  requiredApprovedSubmissions: number;
  idDocument: { type: IdDocumentType; checkedAt: string } | null;
  mawthooqLicenceNumber: string | null;
}

export interface AdminKycView extends KycStatusView {
  override: {
    monthlyLimitSar: number | null;
    instantDailyLimitSar: number | null;
    note: string | null;
    byUserId: string | null;
    at: string | null;
  };
}

export interface WithdrawalQuote {
  amount: MoneyView;
  speed: WithdrawalSpeed;
  fee: MoneyView;
  /** What reaches the creator's bank: amount - fee. */
  net: MoneyView;
  monthlyRemaining: MoneyView;
  instantRemainingToday: MoneyView;
}

export interface DocumentCheckInput {
  documentType: IdDocumentType;
  mawthooqLicenceNumber?: string | null;
}

export interface LimitOverrideInput {
  /** Whole SAR; null clears the override and the tier default applies again. */
  monthlyLimitSar: number | null;
  instantDailyLimitSar: number | null;
  note: string;
}

interface Usage {
  monthlySar: number;
  instantTodaySar: number;
}

/**
 * Works out a creator's withdrawal tier from live data, enforces the tier's limits and
 * prices instant withdrawals. Staff-recorded facts (ID document check, overrides) live in
 * CreatorKyc; everything else is read from the modules that own it.
 */
@Injectable()
export class KycService {
  private readonly logger = new Logger(KycService.name);
  readonly config: KycConfig;

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UserService,
    private readonly profiles: CreatorProfileService,
    private readonly submissions: SubmissionService,
    private readonly fraud: FraudService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGatewayPort,
    env: ConfigService<Env, true>,
  ) {
    const sar = (key: keyof Env): number =>
      Math.round(Number(env.get(key, { infer: true })) * SAR_MINOR);
    this.config = {
      tier1MonthlyLimitSar: sar('KYC_TIER1_MONTHLY_LIMIT_SAR'),
      tier2MonthlyLimitSar: sar('KYC_TIER2_MONTHLY_LIMIT_SAR'),
      instantDailyLimitSar: sar('KYC_INSTANT_DAILY_LIMIT_SAR'),
      instantFeeBps: env.get('KYC_INSTANT_FEE_BPS', { infer: true }),
      instantFeeMinSar: sar('KYC_INSTANT_FEE_MIN_SAR'),
      tier2MinAccountDays: env.get('KYC_TIER2_MIN_ACCOUNT_DAYS', { infer: true }),
      tier2MinApprovedSubmissions: env.get('KYC_TIER2_MIN_APPROVED_SUBMISSIONS', { infer: true }),
      ratesToSar: parseRates(env.get('KYC_RATES_TO_SAR', { infer: true })),
    };
  }

  async status(creatorUserId: string, currencyCode: string): Promise<KycStatusView> {
    const record = await this.record(creatorUserId);
    const facts = await this.facts(creatorUserId, record);
    const tier = computeTier(facts, this.config);
    const limits = limitsFor(tier, this.overrideOf(record), this.config);
    const usage = await this.usage(creatorUserId);
    return this.view(tier, facts, limits, usage, record, this.displayCurrency(currencyCode));
  }

  async adminStatus(creatorUserId: string, currencyCode: string): Promise<AdminKycView> {
    const [view, record] = await Promise.all([
      this.status(creatorUserId, currencyCode),
      this.record(creatorUserId),
    ]);
    return {
      ...view,
      override: {
        monthlyLimitSar: this.wholeSar(record?.monthlyLimitOverrideSar ?? null),
        instantDailyLimitSar: this.wholeSar(record?.instantDailyLimitOverrideSar ?? null),
        note: record?.overrideNote ?? null,
        byUserId: record?.overrideByUserId ?? null,
        at: record?.overrideAt?.toISOString() ?? null,
      },
    };
  }

  /**
   * Checks a withdrawal against the creator's tier and remaining limits and prices it.
   * Throws when it is not allowed. Callers serialise per creator so two requests can't
   * both pass the same remaining limit.
   */
  async quote(
    creatorUserId: string,
    amountMinor: number,
    currencyCode: string,
    speed: WithdrawalSpeed,
  ): Promise<WithdrawalQuote> {
    if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
      throw new BadRequestException('Withdrawal amount must be a positive integer.');
    }
    if (this.config.ratesToSar[currencyCode] === undefined) {
      throw new BadRequestException(`Withdrawals in ${currencyCode} are not available.`);
    }
    const record = await this.record(creatorUserId);
    const facts = await this.facts(creatorUserId, record);
    const tier = computeTier(facts, this.config);
    const limits = limitsFor(tier, this.overrideOf(record), this.config);
    if (!limits.canWithdraw) {
      throw new ForbiddenException(
        'Finish payout setup and identity verification (Tier 1) before withdrawing.',
      );
    }
    if (speed === 'INSTANT' && !limits.instantAllowed) {
      throw new ForbiddenException('Instant withdrawals unlock at Tier 2 (Trusted).');
    }
    const usage = await this.usage(creatorUserId);
    const amountSar = toSarMinor(amountMinor, currencyCode, this.config);
    const monthlyLeftSar = Math.max(0, limits.monthlyLimitSar - usage.monthlySar);
    if (amountSar > monthlyLeftSar) {
      throw new ConflictException(
        `This is over your monthly withdrawal limit. You can withdraw up to ${this.format(fromSarMinor(monthlyLeftSar, currencyCode, this.config), currencyCode)} more this month.`,
      );
    }
    const instantLeftSar = Math.max(0, limits.instantDailyLimitSar - usage.instantTodaySar);
    if (speed === 'INSTANT' && amountSar > instantLeftSar) {
      throw new ConflictException(
        `This is over your daily instant limit. You can withdraw up to ${this.format(fromSarMinor(instantLeftSar, currencyCode, this.config), currencyCode)} instantly today.`,
      );
    }
    const fee = speed === 'INSTANT' ? instantFeeMinor(amountMinor, currencyCode, this.config) : 0;
    if (fee >= amountMinor) {
      throw new BadRequestException('The amount must be larger than the instant withdrawal fee.');
    }
    return {
      amount: { amountMinor, currencyCode },
      speed,
      fee: { amountMinor: fee, currencyCode },
      net: { amountMinor: amountMinor - fee, currencyCode },
      monthlyRemaining: {
        amountMinor: fromSarMinor(monthlyLeftSar, currencyCode, this.config),
        currencyCode,
      },
      instantRemainingToday: {
        amountMinor: fromSarMinor(instantLeftSar, currencyCode, this.config),
        currencyCode,
      },
    };
  }

  async recordDocumentCheck(
    creatorUserId: string,
    adminId: string,
    input: DocumentCheckInput,
  ): Promise<CreatorKyc> {
    const data = {
      idDocumentType: input.documentType,
      idDocumentCheckedAt: new Date(),
      idDocumentCheckedByUserId: adminId,
      ...(input.mawthooqLicenceNumber !== undefined
        ? { mawthooqLicenceNumber: input.mawthooqLicenceNumber?.trim() || null }
        : {}),
    };
    return this.prisma.creatorKyc.upsert({
      where: { creatorUserId },
      update: data,
      create: { creatorUserId, ...data },
    });
  }

  async clearDocumentCheck(creatorUserId: string): Promise<void> {
    await this.prisma.creatorKyc.updateMany({
      where: { creatorUserId },
      data: { idDocumentType: null, idDocumentCheckedAt: null, idDocumentCheckedByUserId: null },
    });
  }

  async setLimitOverride(
    creatorUserId: string,
    adminId: string,
    input: LimitOverrideInput,
  ): Promise<CreatorKyc> {
    const toMinor = (value: number | null): number | null =>
      value === null ? null : Math.round(value * SAR_MINOR);
    const data = {
      monthlyLimitOverrideSar: toMinor(input.monthlyLimitSar),
      instantDailyLimitOverrideSar: toMinor(input.instantDailyLimitSar),
      overrideNote: input.note,
      overrideByUserId: adminId,
      overrideAt: new Date(),
    };
    return this.prisma.creatorKyc.upsert({
      where: { creatorUserId },
      update: data,
      create: { creatorUserId, ...data },
    });
  }

  private record(creatorUserId: string): Promise<CreatorKyc | null> {
    return this.prisma.creatorKyc.findUnique({ where: { creatorUserId } });
  }

  private async facts(creatorUserId: string, record: CreatorKyc | null): Promise<KycFacts> {
    const [user, profile, payoutAccount, submissions, cases] = await Promise.all([
      this.users.findById(creatorUserId),
      this.profiles.getOwn(creatorUserId).catch(() => null),
      this.prisma.payoutAccount.findUnique({ where: { creatorUserId } }),
      this.submissions.listOwn(creatorUserId),
      this.fraud.listForCreator(creatorUserId),
    ]);
    const payoutAccountReady = payoutAccount
      ? await this.gateway.isPayoutAccountReady(payoutAccount.stripeAccountId).catch((error) => {
          this.logger.warn(
            `Payout readiness check failed for ${creatorUserId}: ${error instanceof Error ? error.message : String(error)}`,
          );
          return false;
        })
      : false;
    const createdAt = user?.createdAt ?? new Date();
    return {
      emailVerified: Boolean(user?.emailVerifiedAt),
      phoneVerified: Boolean(user?.phoneVerifiedAt),
      payoutAccountReady,
      identityApproved: profile?.verificationStatus === 'VERIFIED',
      idDocumentChecked: Boolean(record?.idDocumentCheckedAt),
      accountAgeDays: Math.floor((Date.now() - createdAt.getTime()) / DAY_MS),
      approvedSubmissions: submissions.filter((item) => item.status === 'APPROVED').length,
      hasOpenFraudCase: cases.some((item) => item.status === 'OPEN'),
    };
  }

  /** Withdrawals counted this calendar month (UTC) and instant ones today (UTC), in SAR. */
  private async usage(creatorUserId: string): Promise<Usage> {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const rows = await this.prisma.withdrawal.findMany({
      where: {
        creatorUserId,
        status: { in: [...COUNTED_STATUSES] },
        createdAt: { gte: monthStart },
      },
      select: { amount: true, currencyCode: true, speed: true, createdAt: true },
    });
    let monthlySar = 0;
    let instantTodaySar = 0;
    for (const row of rows) {
      const sar = this.config.ratesToSar[row.currencyCode]
        ? toSarMinor(row.amount, row.currencyCode, this.config)
        : 0;
      monthlySar += sar;
      if (row.speed === 'INSTANT' && row.createdAt >= dayStart) instantTodaySar += sar;
    }
    return { monthlySar, instantTodaySar };
  }

  private view(
    tier: KycTier,
    facts: KycFacts,
    limits: KycLimits,
    usage: Usage,
    record: CreatorKyc | null,
    currencyCode: string,
  ): KycStatusView {
    const shown = (sarMinor: number): MoneyView => ({
      amountMinor: fromSarMinor(Math.max(0, sarMinor), currencyCode, this.config),
      currencyCode,
    });
    const requirements: KycRequirementView[] = TIER2_REQUIREMENTS.map((key) => ({
      key,
      tier: TIER1_REQUIREMENTS.includes(key) ? 1 : 2,
      met: requirementMet(key, facts, this.config),
    }));
    return {
      tier,
      nextTier: tier === 2 ? null : ((tier + 1) as 1 | 2),
      missingForNextTier: missingForNextTier(tier, facts, this.config),
      requirements,
      canWithdraw: limits.canWithdraw,
      instantAllowed: limits.instantAllowed,
      overridden: limits.overridden,
      currencyCode,
      monthlyLimit: shown(limits.monthlyLimitSar),
      monthlyUsed: shown(usage.monthlySar),
      monthlyRemaining: shown(limits.monthlyLimitSar - usage.monthlySar),
      instantDailyLimit: shown(limits.instantDailyLimitSar),
      instantUsedToday: shown(usage.instantTodaySar),
      instantRemainingToday: shown(limits.instantDailyLimitSar - usage.instantTodaySar),
      instantFee: {
        bps: this.config.instantFeeBps,
        minimum: {
          amountMinor: instantFeeMinor(0, currencyCode, this.config),
          currencyCode,
        },
      },
      accountAgeDays: facts.accountAgeDays,
      requiredAccountDays: this.config.tier2MinAccountDays,
      approvedSubmissions: facts.approvedSubmissions,
      requiredApprovedSubmissions: this.config.tier2MinApprovedSubmissions,
      idDocument:
        record?.idDocumentType && record.idDocumentCheckedAt
          ? { type: record.idDocumentType, checkedAt: record.idDocumentCheckedAt.toISOString() }
          : null,
      mawthooqLicenceNumber: record?.mawthooqLicenceNumber ?? null,
    };
  }

  private overrideOf(record: CreatorKyc | null): KycOverride | null {
    return record
      ? {
          monthlyLimitSar: record.monthlyLimitOverrideSar,
          instantDailyLimitSar: record.instantDailyLimitOverrideSar,
        }
      : null;
  }

  /** Amounts are shown in the wallet currency when a rate exists, otherwise in SAR. */
  private displayCurrency(currencyCode: string): string {
    return this.config.ratesToSar[currencyCode] !== undefined ? currencyCode : 'SAR';
  }

  private wholeSar(minor: number | null): number | null {
    return minor === null ? null : minor / SAR_MINOR;
  }

  private format(amountMinor: number, currencyCode: string): string {
    return `${(amountMinor / 100).toFixed(2)} ${currencyCode}`;
  }
}
