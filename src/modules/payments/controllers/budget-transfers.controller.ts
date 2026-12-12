import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { BudgetTransferService, BudgetTransferView } from '../application/budget-transfer.service';
import { BudgetTransferDto } from '../dto/payments.dto';

/** Moving unspent budget between a brand's Cash campaigns, or back to its wallet. */
@ApiTags('funding')
@ApiBearerAuth()
@RequirePermission(Permission.CampaignManage)
@Controller('campaigns/:campaignId/budget-transfers')
export class BudgetTransfersController {
  constructor(private readonly transfers: BudgetTransferService) {}

  @Post()
  create(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() dto: BudgetTransferDto,
  ): Promise<BudgetTransferView> {
    return this.transfers.transfer(campaignId, principal.userId, dto);
  }

  @Get()
  list(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<BudgetTransferView[]> {
    return this.transfers.listForCampaign(campaignId, principal.userId);
  }

  // How much of the campaign's budget can be moved right now.
  @Get('movable')
  async movable(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<{ movableMinor: number }> {
    return { movableMinor: await this.transfers.movableMinor(campaignId, principal.userId) };
  }
}
