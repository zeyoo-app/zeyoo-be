import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { VoucherStatusQueryDto } from '../dto/perks.dto';
import { MyParticipationView, ParticipationService } from '../services/participation.service';
import { VoucherService, VoucherView } from '../services/voucher.service';

@ApiTags('perks')
@ApiBearerAuth()
@RequirePermission(Permission.CampaignApply)
@Controller()
export class MyPerksController {
  constructor(
    private readonly participations: ParticipationService,
    private readonly vouchers: VoucherService,
  ) {}

  /** Perk campaigns the creator joined, with days left and voucher state (P25). */
  @Get('me/participations')
  myParticipations(@CurrentUser() principal: Principal): Promise<MyParticipationView[]> {
    return this.participations.listMine(principal.userId);
  }

  /** Wallet › Perks: active, used and expired vouchers (P26). */
  @Get('me/vouchers')
  list(
    @CurrentUser() principal: Principal,
    @Query() query: VoucherStatusQueryDto,
  ): Promise<VoucherView[]> {
    return this.vouchers.listMine(principal.userId, query.status);
  }

  @Get('vouchers/:voucherId')
  get(
    @CurrentUser() principal: Principal,
    @Param('voucherId', ParseUUIDPipe) voucherId: string,
  ): Promise<VoucherView> {
    return this.vouchers.getMine(voucherId, principal.userId);
  }

  /** Redeem now, tapped at the counter (P27 → P28). Works once. */
  @HttpCode(HttpStatus.OK)
  @Post('vouchers/:voucherId/redeem')
  redeem(
    @CurrentUser() principal: Principal,
    @Param('voucherId', ParseUUIDPipe) voucherId: string,
  ): Promise<VoucherView> {
    return this.vouchers.redeem(voucherId, principal.userId);
  }
}
