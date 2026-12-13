import {
  Body,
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
import { ApiCreatedResponse, ApiHeader, ApiOkResponse, ApiOperation } from '@nestjs/swagger';
import {
  CreateWebhookEndpointDto,
  DeliveriesQueryDto,
  UpdateWebhookEndpointDto,
} from '../dto/public-api.dto';
import { ApiKeyContext, CurrentApiKey } from '../http/api-key-context';
import { RequireScopes } from '../http/require-scopes.decorator';
import { ApiScope } from '../scopes';
import {
  PublicWebhookEndpoint,
  WebhookDeliveryRow,
  WebhookEndpointWithSecret,
  WebhooksService,
} from '../services/webhooks.service';
import { pageOf, WEBHOOK_DELIVERY_SCHEMA, WEBHOOK_ENDPOINT_SCHEMA } from './openapi-schemas';
import { PublicApiController } from './public-api-controller.decorator';

@RequireScopes(ApiScope.WebhooksManage)
@PublicApiController('webhooks', 'Webhooks')
export class PublicWebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @ApiOperation({ summary: 'List webhook endpoints.' })
  @ApiOkResponse({ schema: { type: 'array', items: WEBHOOK_ENDPOINT_SCHEMA } })
  @Get()
  list(@CurrentApiKey() key: ApiKeyContext): Promise<PublicWebhookEndpoint[]> {
    return this.webhooks.list(key.organizationId);
  }

  @ApiOperation({
    summary: 'Add a webhook endpoint.',
    description:
      'The response carries the signing secret once. Each delivery has a "Zeyoo-Signature: t=<unix>,v1=<hex>" header: HMAC-SHA256 of "<t>.<raw body>" with the secret.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiCreatedResponse({ schema: WEBHOOK_ENDPOINT_SCHEMA })
  @Post()
  create(
    @CurrentApiKey() key: ApiKeyContext,
    @Body() dto: CreateWebhookEndpointDto,
  ): Promise<WebhookEndpointWithSecret> {
    return this.webhooks.create(key.organizationId, dto);
  }

  @ApiOperation({ summary: 'Recent deliveries and their outcomes.' })
  @ApiOkResponse({ schema: pageOf(WEBHOOK_DELIVERY_SCHEMA) })
  @Get('deliveries')
  deliveries(
    @CurrentApiKey() key: ApiKeyContext,
    @Query() query: DeliveriesQueryDto,
  ): Promise<{ items: WebhookDeliveryRow[]; total: number; page: number; pageSize: number }> {
    return this.webhooks.deliveries(key.organizationId, query);
  }

  @ApiOperation({ summary: 'Change an endpoint’s URL, events, or turn it on or off.' })
  @ApiOkResponse({ schema: WEBHOOK_ENDPOINT_SCHEMA })
  @Patch(':endpointId')
  update(
    @CurrentApiKey() key: ApiKeyContext,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
    @Body() dto: UpdateWebhookEndpointDto,
  ): Promise<PublicWebhookEndpoint> {
    return this.webhooks.update(key.organizationId, endpointId, dto);
  }

  @ApiOperation({ summary: 'Remove an endpoint.' })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':endpointId')
  remove(
    @CurrentApiKey() key: ApiKeyContext,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
  ): Promise<void> {
    return this.webhooks.remove(key.organizationId, endpointId);
  }
}
