import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { AdminKycView, KycService, KycStatusView } from '../application/kyc.service';
import { WalletService } from '../application/wallet.service';
import { KycDocumentCheckDto, KycLimitOverrideDto } from '../dto/payments.dto';

@ApiTags('kyc')
@ApiBearerAuth()
@Controller()
export class KycController {
  constructor(
    private readonly kyc: KycService,
    private readonly wallet: WalletService,
  ) {}

  // The creator's withdrawal tier, what unlocks the next one and what is left this month.
  @RequirePermission(Permission.WithdrawalRequest)
  @Get('me/kyc')
  async status(@CurrentUser() principal: Principal): Promise<KycStatusView> {
    const currency = await this.wallet.creatorCurrency(principal.userId);
    return this.kyc.status(principal.userId, currency);
  }

  @RequirePermission(Permission.AdminAccess, Permission.AdminPeople)
  @Get('admin/creators/:userId/kyc')
  async adminStatus(@Param('userId', ParseUUIDPipe) userId: string): Promise<AdminKycView> {
    const currency = await this.wallet.creatorCurrency(userId);
    return this.kyc.adminStatus(userId, currency);
  }

  // Audited like every write under /admin (AdminAuditLog).
  @RequirePermission(Permission.AdminAccess, Permission.AdminPeople)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Put('admin/creators/:userId/kyc/document-check')
  async recordDocumentCheck(
    @CurrentUser() principal: Principal,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: KycDocumentCheckDto,
  ): Promise<void> {
    await this.kyc.recordDocumentCheck(userId, principal.userId, dto);
  }

  @RequirePermission(Permission.AdminAccess, Permission.AdminPeople)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('admin/creators/:userId/kyc/document-check')
  async clearDocumentCheck(@Param('userId', ParseUUIDPipe) userId: string): Promise<void> {
    await this.kyc.clearDocumentCheck(userId);
  }

  @RequirePermission(Permission.AdminAccess, Permission.AdminFinance)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Put('admin/creators/:userId/kyc/limits')
  async setLimitOverride(
    @CurrentUser() principal: Principal,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: KycLimitOverrideDto,
  ): Promise<void> {
    await this.kyc.setLimitOverride(userId, principal.userId, dto);
  }
}
