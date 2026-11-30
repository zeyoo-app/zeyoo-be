import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { VoucherLookupQueryDto } from '../dto/perks.dto';
import { PerksSummaryService, PerksSummaryView } from '../services/perks-summary.service';
import { VoucherLookupView, VoucherService } from '../services/voucher.service';

@ApiTags('perks')
@ApiBearerAuth()
@RequirePermission(Permission.CampaignManage)
@Controller('organizations/:organizationId')
export class OrgPerksController {
  constructor(
    private readonly summary: PerksSummaryService,
    private readonly vouchers: VoucherService,
  ) {}

  /** Perks tab tiles on the company dashboard (P7). */
  @Get('perks/summary')
  getSummary(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<PerksSummaryView> {
    return this.summary.forOrganization(organizationId, principal.userId);
  }

  /** Staff check a voucher code shown at the counter. */
  @Get('vouchers/lookup')
  lookup(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Query() query: VoucherLookupQueryDto,
  ): Promise<VoucherLookupView> {
    return this.vouchers.lookup(organizationId, principal.userId, query.code);
  }
}
