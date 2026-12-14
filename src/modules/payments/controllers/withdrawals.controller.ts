import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Withdrawal } from '@prisma/client';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { WithdrawalQuote } from '../application/kyc.service';
import { WithdrawalService } from '../application/withdrawal.service';
import { RequestWithdrawalDto, WithdrawalQuoteDto } from '../dto/payments.dto';

@ApiTags('withdrawals')
@ApiBearerAuth()
@RequirePermission(Permission.WithdrawalRequest)
@Controller('me/withdrawals')
export class WithdrawalsController {
  constructor(private readonly withdrawals: WithdrawalService) {}

  @Post()
  request(
    @CurrentUser() principal: Principal,
    @Body() dto: RequestWithdrawalDto,
  ): Promise<Withdrawal> {
    return this.withdrawals.request(principal.userId, dto.amountMinor, dto.currencyCode, dto.speed);
  }

  // The fee and remaining limits for a withdrawal, shown before the creator confirms.
  @Get('quote')
  quote(
    @CurrentUser() principal: Principal,
    @Query() query: WithdrawalQuoteDto,
  ): Promise<WithdrawalQuote> {
    return this.withdrawals.quote(
      principal.userId,
      query.amountMinor,
      query.currencyCode,
      query.speed,
    );
  }

  @Get()
  list(@CurrentUser() principal: Principal): Promise<Withdrawal[]> {
    return this.withdrawals.listOwn(principal.userId);
  }
}
