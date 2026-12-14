import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { MembershipService } from '@modules/iam/iam.public';
import {
  CreateWebhookEndpointDto,
  DeliveriesQueryDto,
  UpdateWebhookEndpointDto,
} from '../dto/public-api.dto';
import {
  PublicWebhookEndpoint,
  WebhookDeliveryRow,
  WebhookEndpointWithSecret,
  WebhooksService,
} from '../services/webhooks.service';

/** Settings → API → Webhooks: an organization owner manages endpoints and sees deliveries. */
@ApiTags('webhooks')
@ApiBearerAuth()
@RequirePermission(Permission.ApiKeyManage)
@Controller('organizations/:organizationId/webhooks')
export class WebhooksController {
  constructor(
    private readonly webhooks: WebhooksService,
    private readonly memberships: MembershipService,
  ) {}

  @Get()
  async list(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<PublicWebhookEndpoint[]> {
    await this.memberships.assertOwner(organizationId, principal.userId);
    return this.webhooks.list(organizationId);
  }

  @Post()
  async create(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() dto: CreateWebhookEndpointDto,
  ): Promise<WebhookEndpointWithSecret> {
    await this.memberships.assertOwner(organizationId, principal.userId);
    return this.webhooks.create(organizationId, dto);
  }

  @Get('deliveries')
  async deliveries(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Query() query: DeliveriesQueryDto,
  ): Promise<{ items: WebhookDeliveryRow[]; total: number; page: number; pageSize: number }> {
    await this.memberships.assertOwner(organizationId, principal.userId);
    return this.webhooks.deliveries(organizationId, query);
  }

  @HttpCode(HttpStatus.OK)
  @Post('deliveries/:deliveryId/retry')
  async retry(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('deliveryId', ParseUUIDPipe) deliveryId: string,
  ): Promise<{ id: string }> {
    await this.memberships.assertOwner(organizationId, principal.userId);
    return this.webhooks.retry(organizationId, deliveryId);
  }

  @Patch(':endpointId')
  async update(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
    @Body() dto: UpdateWebhookEndpointDto,
  ): Promise<PublicWebhookEndpoint> {
    await this.memberships.assertOwner(organizationId, principal.userId);
    return this.webhooks.update(organizationId, endpointId, dto);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':endpointId')
  async remove(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
  ): Promise<void> {
    await this.memberships.assertOwner(organizationId, principal.userId);
    await this.webhooks.remove(organizationId, endpointId);
  }

  @HttpCode(HttpStatus.OK)
  @Post(':endpointId/rotate-secret')
  async rotateSecret(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
  ): Promise<WebhookEndpointWithSecret> {
    await this.memberships.assertOwner(organizationId, principal.userId);
    return this.webhooks.rotateSecret(organizationId, endpointId);
  }

  @HttpCode(HttpStatus.ACCEPTED)
  @Post(':endpointId/test')
  async sendTest(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
  ): Promise<{ deliveryId: string }> {
    await this.memberships.assertOwner(organizationId, principal.userId);
    return this.webhooks.sendTest(organizationId, endpointId);
  }
}
