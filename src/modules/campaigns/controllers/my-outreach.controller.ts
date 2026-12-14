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
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { MuteBrandDto, RespondToOfferDto, UpdateOutreachPreferencesDto } from '../dto/outreach.dto';
import {
  MutedBrand,
  OutreachPreferenceService,
  OutreachPreferenceView,
} from '../services/outreach-preference.service';
import { OutreachService, OutreachThread } from '../services/outreach.service';

/** The creator's side: offers from brands, answers, and the outreach controls. */
@ApiTags('outreach')
@ApiBearerAuth()
@Controller('me')
export class MyOutreachController {
  constructor(
    private readonly outreach: OutreachService,
    private readonly preferences: OutreachPreferenceService,
  ) {}

  @RequirePermission(Permission.CampaignApply)
  @Get('outreach')
  list(@CurrentUser() principal: Principal): Promise<OutreachThread[]> {
    return this.outreach.listForCreator(principal.userId);
  }

  @RequirePermission(Permission.CampaignApply)
  @Get('outreach/:invitationId')
  get(
    @CurrentUser() principal: Principal,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
  ): Promise<OutreachThread> {
    return this.outreach.getForCreator(invitationId, principal.userId);
  }

  @RequirePermission(Permission.CampaignApply)
  @Post('outreach/:invitationId/offers/:offerId/respond')
  respond(
    @CurrentUser() principal: Principal,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
    @Param('offerId', ParseUUIDPipe) offerId: string,
    @Body() dto: RespondToOfferDto,
  ): Promise<OutreachThread> {
    return this.outreach.respondAsCreator(invitationId, offerId, principal.userId, dto);
  }

  // Time zone and language apply to every user; "Receive offers from brands" to creators.
  @Get('outreach-settings')
  settings(@CurrentUser() principal: Principal): Promise<OutreachPreferenceView> {
    return this.preferences.get(principal.userId);
  }

  @Patch('outreach-settings')
  updateSettings(
    @CurrentUser() principal: Principal,
    @Body() dto: UpdateOutreachPreferencesDto,
  ): Promise<OutreachPreferenceView> {
    return this.preferences.update(principal.userId, dto);
  }

  @RequirePermission(Permission.CampaignApply)
  @Get('outreach-mutes')
  mutes(@CurrentUser() principal: Principal): Promise<MutedBrand[]> {
    return this.preferences.listMutes(principal.userId);
  }

  @RequirePermission(Permission.CampaignApply)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('outreach-mutes')
  async mute(@CurrentUser() principal: Principal, @Body() dto: MuteBrandDto): Promise<void> {
    await this.preferences.mute(principal.userId, dto.organizationId);
  }

  @RequirePermission(Permission.CampaignApply)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('outreach-mutes/:organizationId')
  unmute(
    @CurrentUser() principal: Principal,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<void> {
    return this.preferences.unmute(principal.userId, organizationId);
  }
}
