import { Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ClipCheck } from '@prisma/client';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { ClipCheckService } from '../services/clip-check.service';
import { ClipProjectView, FindClipsService } from '../services/find-clips.service';
import { LicenceService } from '../services/licence.service';
import { ClipperView, ProgrammeService, SubmittedClip } from '../services/programme.service';

@ApiTags('clipping')
@ApiBearerAuth()
@Controller()
export class ClipProgrammeController {
  constructor(
    private readonly programme: ProgrammeService,
    private readonly licences: LicenceService,
    private readonly findClips: FindClipsService,
    private readonly checks: ClipCheckService,
  ) {}

  /** The terms, the clipper's licence and allowance, and the clips they sent in. */
  @RequirePermission(Permission.ContentSubmit)
  @Get('campaigns/:campaignId/clipping')
  forClipper(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<ClipperView> {
    return this.programme.forClipper(campaignId, principal.userId);
  }

  /** Agrees to the clipping rules, which also joins the campaign. */
  @RequirePermission(Permission.ContentSubmit)
  @HttpCode(HttpStatus.OK)
  @Post('campaigns/:campaignId/clip-licence')
  async agree(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<{ agreedAt: Date }> {
    const { agreedAt } = await this.licences.agree(campaignId, principal.userId);
    return { agreedAt };
  }

  @RequirePermission(Permission.ContentSubmit)
  @Get('campaigns/:campaignId/clip-projects')
  projects(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<ClipProjectView[]> {
    return this.findClips.list(campaignId, principal.userId);
  }

  /** Every clip sent in, with its checks, views and earnings, for the brand. */
  @RequirePermission(Permission.CampaignManage)
  @Get('campaigns/:campaignId/clips')
  forBrand(
    @CurrentUser() principal: Principal,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<SubmittedClip[]> {
    return this.programme.forBrand(campaignId, principal.userId);
  }

  /** Runs a clip's checks again, e.g. after its caption was fixed. */
  @HttpCode(HttpStatus.ACCEPTED)
  @Post('submissions/:submissionId/clip-check')
  checkAgain(
    @CurrentUser() principal: Principal,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
  ): Promise<ClipCheck> {
    return this.checks.checkAgain(submissionId, principal.userId);
  }
}
