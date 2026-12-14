import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { MembershipService } from '@modules/iam/iam.public';
import { CreateApiKeyDto } from '../dto/public-api.dto';
import { ApiAccessOverview, ApiAccessService } from '../services/api-access.service';
import { ApiKeysService, CreatedApiKey, PublicApiKey } from '../services/api-keys.service';

/** Settings → API: an organization owner manages the organization's keys. */
@ApiTags('api-keys')
@ApiBearerAuth()
@RequirePermission(Permission.ApiKeyManage)
@Controller('organizations/:organizationId')
export class ApiKeysController {
  constructor(
    private readonly apiKeys: ApiKeysService,
    private readonly access: ApiAccessService,
    private readonly memberships: MembershipService,
  ) {}

  @Post('api-keys')
  create(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() dto: CreateApiKeyDto,
  ): Promise<CreatedApiKey> {
    return this.apiKeys.create(organizationId, principal.userId, dto.name, dto.scopes);
  }

  @Get('api-keys')
  list(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<PublicApiKey[]> {
    return this.apiKeys.list(organizationId, principal.userId);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('api-keys/:apiKeyId')
  revoke(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('apiKeyId', ParseUUIDPipe) apiKeyId: string,
  ): Promise<void> {
    return this.apiKeys.revoke(organizationId, principal.userId, apiKeyId);
  }

  /** Which scopes this organization may use, and its rate limit. */
  @Get('api-access')
  async apiAccess(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<ApiAccessOverview> {
    await this.memberships.assertOwner(organizationId, principal.userId);
    return this.access.overview(organizationId);
  }
}
