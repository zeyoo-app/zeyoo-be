import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { MetricService, PostCountedViews } from '../services/metric.service';

@ApiTags('metrics')
@ApiBearerAuth()
@RequirePermission(Permission.ContentSubmit)
@Controller('me/campaigns/:campaignId/counted-views')
export class CreatorViewsController {
  constructor(private readonly metrics: MetricService) {}

  /** The creator's own posts on a campaign: raw vs counted views and why any were left out. */
  @Get()
  mine(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<PostCountedViews[]> {
    return this.metrics.countedViewsForCreator(campaignId, principal.userId);
  }
}
