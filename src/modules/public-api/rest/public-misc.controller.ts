import { Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AnalyticsService } from '@modules/analytics/analytics.public';
import { CreatorProfileService } from '@modules/creators/creators.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { listQuerySchema } from '../dto/public-api.dto';
import { ApiKeyContext, CurrentApiKey } from '../http/api-key-context';
import { RequireScopes } from '../http/require-scopes.decorator';
import { ApiScope } from '../scopes';
import { ApiAccessService } from '../services/api-access.service';
import { PublicCreator, toPublicCreator } from '../services/public-shapes';
import { CREATOR_SCHEMA, listOf, PERFORMANCE_SCHEMA } from './openapi-schemas';
import { ListPage, paginate } from './owned.service';
import { PublicApiController } from './public-api-controller.decorator';

class CreatorListQueryDto extends createZodDto(
  listQuerySchema.extend({
    platform: z.enum(['TIKTOK', 'INSTAGRAM', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK']).optional(),
    verifiedOnly: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
  }),
) {}

type OrganizationPerformance = Awaited<ReturnType<AnalyticsService['organizationPerformance']>>;

export interface PublicKeyInfo {
  object: 'api_key';
  id: string;
  organization: { id: string; name: string };
  scopes: string[];
  writeAccess: boolean;
  requestsPerMinute: number;
}

@PublicApiController('', 'Account')
export class PublicAccountController {
  constructor(
    private readonly organizations: OrganizationService,
    private readonly access: ApiAccessService,
    private readonly analytics: AnalyticsService,
  ) {}

  @ApiOperation({ summary: 'The calling key: its organization, scopes and rate limit.' })
  @Get('me')
  async me(@CurrentApiKey() key: ApiKeyContext): Promise<PublicKeyInfo> {
    const [organization, access] = await Promise.all([
      this.organizations.getForMember(key.organizationId, key.actingUserId),
      this.access.forOrganization(key.organizationId),
    ]);
    return {
      object: 'api_key',
      id: key.apiKeyId,
      organization: { id: organization.id, name: organization.name },
      scopes: key.scopes,
      writeAccess: access.writeAccess,
      requestsPerMinute: access.requestsPerMinute,
    };
  }

  @ApiOperation({ summary: 'Views and creator payouts for every campaign, with totals.' })
  @ApiOkResponse({ schema: PERFORMANCE_SCHEMA })
  @RequireScopes(ApiScope.AnalyticsRead)
  @Get('performance')
  performance(@CurrentApiKey() key: ApiKeyContext): Promise<OrganizationPerformance> {
    return this.analytics.organizationPerformance(key.organizationId, key.actingUserId);
  }
}

@PublicApiController('creators', 'Creators')
export class PublicCreatorsController {
  constructor(private readonly profiles: CreatorProfileService) {}

  @ApiOperation({ summary: 'Search the creator directory (public profile fields only).' })
  @ApiOkResponse({ schema: listOf(CREATOR_SCHEMA) })
  @RequireScopes(ApiScope.CreatorsRead)
  @Get()
  async list(@Query() query: CreatorListQueryDto): Promise<ListPage<PublicCreator>> {
    const profiles = await this.profiles.listDirectory({
      platform: query.platform,
      verifiedOnly: query.verifiedOnly,
    });
    return paginate(profiles.map(toPublicCreator), query);
  }

  @ApiOperation({ summary: "One creator's public profile and track record." })
  @ApiOkResponse({ schema: CREATOR_SCHEMA })
  @RequireScopes(ApiScope.CreatorsRead)
  @Get(':creatorId')
  async get(@Param('creatorId', ParseUUIDPipe) creatorId: string): Promise<PublicCreator> {
    return toPublicCreator(await this.profiles.getPublicByUserId(creatorId));
  }
}
