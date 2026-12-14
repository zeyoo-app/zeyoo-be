import { Module } from '@nestjs/common';
import { AnalyticsModule } from '@modules/analytics/analytics.public';
import { CampaignsModule } from '@modules/campaigns/campaigns.public';
import { CreatorsModule } from '@modules/creators/creators.public';
import { IamModule } from '@modules/iam/iam.public';
import { SocialModule } from '@modules/social/social.public';
import { SubmissionsModule } from '@modules/submissions/submissions.public';
import { AdminApiController } from './controllers/admin-api.controller';
import { ApiKeysController } from './controllers/api-keys.controller';
import { WebhooksController } from './controllers/webhooks.controller';
import { ApiKeyGuard } from './http/api-key.guard';
import { IdempotencyInterceptor } from './http/idempotency.interceptor';
import { OwnedRecords } from './rest/owned.service';
import { PublicCampaignsController } from './rest/public-campaigns.controller';
import { PublicAccountController, PublicCreatorsController } from './rest/public-misc.controller';
import { PublicSubmissionsController } from './rest/public-submissions.controller';
import { PublicWebhooksController } from './rest/public-webhooks.controller';
import { ApiAccessService } from './services/api-access.service';
import { ApiKeysService } from './services/api-keys.service';
import { IdempotencyService } from './services/idempotency.service';
import { OpenApiScheduler } from './services/open-api.scheduler';
import { RateLimiterService } from './services/rate-limiter.service';
import { RequestLogService } from './services/request-log.service';
import { WebhookDispatcherService } from './services/webhook-dispatcher.service';
import { WebhookEventsService } from './services/webhook-events.service';
import { WebhooksService } from './services/webhooks.service';

/** The /public/v1 controllers: the only routes in the public OpenAPI document. */
export const PUBLIC_REST_CONTROLLERS = [
  PublicAccountController,
  PublicCampaignsController,
  PublicSubmissionsController,
  PublicCreatorsController,
  PublicWebhooksController,
];

/**
 * Open API: brand API keys and the access flags staff set, the /public/v1 REST API
 * (rate limits, idempotent POSTs, request log), and signed webhooks.
 */
@Module({
  imports: [
    IamModule,
    CampaignsModule,
    SubmissionsModule,
    AnalyticsModule,
    CreatorsModule,
    SocialModule,
  ],
  controllers: [
    ApiKeysController,
    WebhooksController,
    AdminApiController,
    ...PUBLIC_REST_CONTROLLERS,
  ],
  providers: [
    ApiAccessService,
    ApiKeysService,
    RateLimiterService,
    IdempotencyService,
    RequestLogService,
    WebhooksService,
    WebhookDispatcherService,
    WebhookEventsService,
    OpenApiScheduler,
    ApiKeyGuard,
    IdempotencyInterceptor,
    OwnedRecords,
  ],
  exports: [WebhookDispatcherService],
})
export class PublicApiModule {}
