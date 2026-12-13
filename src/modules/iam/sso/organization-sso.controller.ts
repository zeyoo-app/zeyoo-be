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
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { OrganizationSsoView, SsoSettingsService } from './sso-settings.service';
import { AddSsoDomainDto, SaveSsoConnectionDto, UpdateSsoPolicyDto } from './sso.dto';

// Organization Settings -> SSO. Owners only (checked in the service).
@ApiTags('organization-sso')
@ApiBearerAuth()
@RequirePermission(Permission.OrgManage)
@Controller('organizations/:organizationId/sso')
export class OrganizationSsoController {
  constructor(private readonly settings: SsoSettingsService) {}

  @Get()
  get(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<OrganizationSsoView> {
    return this.settings.getForOwner(organizationId, principal.userId);
  }

  @Patch()
  updatePolicy(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() dto: UpdateSsoPolicyDto,
  ): Promise<OrganizationSsoView> {
    return this.settings.updatePolicy(organizationId, principal.userId, dto);
  }

  @Post('domains')
  addDomain(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() dto: AddSsoDomainDto,
  ): Promise<OrganizationSsoView> {
    return this.settings.addDomain(organizationId, principal.userId, dto.domain);
  }

  // Checks DNS for the TXT record right now.
  @HttpCode(HttpStatus.OK)
  @Post('domains/:domainId/verify')
  verifyDomain(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('domainId', ParseUUIDPipe) domainId: string,
  ): Promise<OrganizationSsoView> {
    return this.settings.verifyDomain(organizationId, principal.userId, domainId);
  }

  @Delete('domains/:domainId')
  removeDomain(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('domainId', ParseUUIDPipe) domainId: string,
  ): Promise<OrganizationSsoView> {
    return this.settings.removeDomain(organizationId, principal.userId, domainId);
  }

  @Put('connection')
  saveConnection(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() dto: SaveSsoConnectionDto,
  ): Promise<OrganizationSsoView> {
    return this.settings.saveConnection(organizationId, principal.userId, dto);
  }

  @Delete('connection')
  removeConnection(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<OrganizationSsoView> {
    return this.settings.removeConnection(organizationId, principal.userId);
  }
}
