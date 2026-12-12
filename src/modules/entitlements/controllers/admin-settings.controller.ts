import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { OrganizationFeeOverride, PlatformSettings } from '@prisma/client';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { SetFeeOverrideDto, UpdatePlatformSettingsDto } from '../dto/settings.dto';
import { FeeOverrideView, PlatformSettingsService } from '../services/platform-settings.service';

/** Platform fees and payout timing, edited by staff with the finance area. */
@ApiTags('admin')
@ApiBearerAuth()
@RequirePermission(Permission.AdminAccess, Permission.AdminFinance)
@Controller('admin/settings')
export class AdminSettingsController {
  constructor(private readonly settings: PlatformSettingsService) {}

  @Get('platform')
  get(): Promise<PlatformSettings> {
    return this.settings.get();
  }

  @Put('platform')
  update(
    @CurrentUser() principal: Principal,
    @Body() dto: UpdatePlatformSettingsDto,
  ): Promise<PlatformSettings> {
    return this.settings.update(dto, principal.userId);
  }

  @Get('fee-overrides')
  listOverrides(): Promise<FeeOverrideView[]> {
    return this.settings.listFeeOverrides();
  }

  @Put('fee-overrides/:organizationId')
  setOverride(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() dto: SetFeeOverrideDto,
  ): Promise<OrganizationFeeOverride> {
    return this.settings.setFeeOverride(
      organizationId,
      dto.cashFeeBps,
      dto.reason,
      principal.userId,
    );
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('fee-overrides/:organizationId')
  clearOverride(@Param('organizationId', ParseUUIDPipe) organizationId: string): Promise<void> {
    return this.settings.clearFeeOverride(organizationId);
  }
}
