import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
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
import { CreateBadgeDto, PlatformChallengeDto, UpdateBadgeDto } from '../dto/gamification.dto';
import {
  AchievementsService,
  AdminBadgeView,
  AdminCreatorXpView,
  ProgramMember,
} from '../services/achievements.service';
import {
  AdminChallengeView,
  BadgeView,
  ChallengeService,
  ChallengeView,
} from '../services/challenge.service';

@ApiTags('admin')
@ApiBearerAuth()
@RequirePermission(Permission.AdminAccess, Permission.AdminCampaigns)
@Controller('admin/gamification')
export class AdminGamificationController {
  constructor(
    private readonly challenges: ChallengeService,
    private readonly achievements: AchievementsService,
  ) {}

  @Get('challenges')
  listChallenges(): Promise<AdminChallengeView[]> {
    return this.challenges.listForStaff();
  }

  @Get('challenges/:challengeId')
  getChallenge(@Param('challengeId', ParseUUIDPipe) challengeId: string): Promise<ChallengeView> {
    return this.challenges.getForStaff(challengeId);
  }

  @Post('challenges')
  createChallenge(
    @CurrentUser() principal: Principal,
    @Body() dto: PlatformChallengeDto,
  ): Promise<ChallengeView> {
    // Cash prizes spend Zeyoo's money, so they need the finance area too.
    if (dto.prizePoolAmount > 0 && !principal.permissions.includes(Permission.AdminFinance)) {
      throw new ForbiddenException('Only finance staff can offer a cash prize.');
    }
    return this.challenges.createPlatform(principal.userId, dto);
  }

  /** Ends a challenge without prizes; its prize money goes back to who paid it. */
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('challenges/:challengeId/cancel')
  cancelChallenge(@Param('challengeId', ParseUUIDPipe) challengeId: string): Promise<void> {
    return this.challenges.cancel(challengeId);
  }

  @Get('badges')
  listBadges(): Promise<AdminBadgeView[]> {
    return this.achievements.listBadges();
  }

  @Post('badges')
  createBadge(@Body() dto: CreateBadgeDto): Promise<BadgeView> {
    return this.achievements.createBadge(dto);
  }

  @Patch('badges/:badgeId')
  updateBadge(
    @Param('badgeId', ParseUUIDPipe) badgeId: string,
    @Body() dto: UpdateBadgeDto,
  ): Promise<BadgeView> {
    return this.achievements.updateBadge(badgeId, dto);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Put('badges/:badgeId/creators/:creatorUserId')
  giveBadge(
    @CurrentUser() principal: Principal,
    @Param('badgeId', ParseUUIDPipe) badgeId: string,
    @Param('creatorUserId', ParseUUIDPipe) creatorUserId: string,
  ): Promise<void> {
    return this.achievements.giveBadge(badgeId, creatorUserId, principal.userId);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('badges/:badgeId/creators/:creatorUserId')
  takeBadge(
    @Param('badgeId', ParseUUIDPipe) badgeId: string,
    @Param('creatorUserId', ParseUUIDPipe) creatorUserId: string,
  ): Promise<void> {
    return this.achievements.takeBadge(badgeId, creatorUserId);
  }

  /** A creator's XP ledger, for checking a score. */
  @Get('creators/:creatorUserId')
  creatorXp(
    @Param('creatorUserId', ParseUUIDPipe) creatorUserId: string,
  ): Promise<AdminCreatorXpView> {
    return this.achievements.creatorXp(creatorUserId);
  }

  @Get('program')
  program(): Promise<ProgramMember[]> {
    return this.achievements.programMembers();
  }
}
