import { Body, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { HostedFlowDto } from '../dto/subscribe.dto';
import { BillingService, SubscribeAndPublishResult } from '../services/billing.service';

@ApiTags('billing')
@ApiBearerAuth()
@Controller('campaigns/:campaignId')
export class PerkPublishController {
  constructor(private readonly billing: BillingService) {}

  /**
   * Subscribe & Publish (P17): subscribes the company to Zeyoo Perks on its saved card
   * and publishes this Perk campaign. Already subscribed: just publishes it.
   */
  @RequirePermission(Permission.OrgManage)
  @HttpCode(HttpStatus.OK)
  @Post('subscribe-and-publish')
  subscribeAndPublish(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() dto: HostedFlowDto,
  ): Promise<SubscribeAndPublishResult> {
    return this.billing.subscribeAndPublish(campaignId, principal.userId, dto.client);
  }
}
