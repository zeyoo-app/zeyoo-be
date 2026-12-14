import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { AdminApiKeysQueryDto, PageQueryDto, UpdateApiAccessDto } from '../dto/public-api.dto';
import { ApiAccess, ApiAccessService } from '../services/api-access.service';
import {
  AdminApiKeyRow,
  ApiKeysService,
  ApiRequestLogRow,
  Page,
} from '../services/api-keys.service';

/**
 * Back office: every organization's Open API keys (list, request log, revoke) and the
 * two per-organization flags. Writes are audited by the admin module's interceptor.
 */
@ApiTags('admin')
@ApiBearerAuth()
@RequirePermission(Permission.AdminAccess, Permission.AdminTrust)
@Controller('admin')
export class AdminApiController {
  constructor(
    private readonly apiKeys: ApiKeysService,
    private readonly access: ApiAccessService,
  ) {}

  @Get('api-keys')
  list(@Query() query: AdminApiKeysQueryDto): Promise<Page<AdminApiKeyRow>> {
    return this.apiKeys.listAll(query);
  }

  @Get('api-keys/:apiKeyId/requests')
  requests(
    @Param('apiKeyId', ParseUUIDPipe) apiKeyId: string,
    @Query() query: PageQueryDto,
  ): Promise<Page<ApiRequestLogRow>> {
    return this.apiKeys.requestLog(apiKeyId, query);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('api-keys/:apiKeyId/revoke')
  revoke(@Param('apiKeyId', ParseUUIDPipe) apiKeyId: string): Promise<void> {
    return this.apiKeys.revokeAsStaff(apiKeyId);
  }

  @Get('organizations/:organizationId/api-access')
  getAccess(@Param('organizationId', ParseUUIDPipe) organizationId: string): Promise<ApiAccess> {
    return this.access.forOrganization(organizationId);
  }

  @Put('organizations/:organizationId/api-access')
  setAccess(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() dto: UpdateApiAccessDto,
  ): Promise<ApiAccess> {
    return this.access.update(organizationId, dto, principal.userId);
  }
}
