import { Body, Controller, Get, Param, ParseUUIDPipe, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Principal } from '@platform/auth';
import { Permission, RequirePermission } from '@platform/rbac';
import { LeaderboardQueryDto, ProgramReplyDto } from '../dto/gamification.dto';
import {
  AchievementsService,
  AchievementsView,
  ProgressView,
} from '../services/achievements.service';
import { ChallengeService, ChallengeView } from '../services/challenge.service';
import { LeaderboardService, LeaderboardView } from '../services/leaderboard.service';

@ApiTags('gamification')
@ApiBearerAuth()
@Controller()
export class CreatorProgressController {
  constructor(
    private readonly achievements: AchievementsService,
    private readonly leaderboards: LeaderboardService,
    private readonly challenges: ChallengeService,
  ) {}

  /** XP, level, streak, badges and the latest points. */
  @RequirePermission(Permission.CampaignApply)
  @Get('me/progress')
  progress(@CurrentUser() principal: Principal): Promise<ProgressView> {
    return this.achievements.progress(principal.userId);
  }

  /** An Icon creator accepts (or leaves) Zeyoo's creator programme. */
  @RequirePermission(Permission.CampaignApply)
  @Put('me/progress/program')
  replyToProgram(
    @CurrentUser() principal: Principal,
    @Body() dto: ProgramReplyDto,
  ): Promise<ProgressView> {
    return this.achievements.replyToProgram(principal.userId, dto.join);
  }

  /** This week's or month's XP board: the top 50 and the viewer's own place. */
  @RequirePermission(Permission.CampaignApply)
  @Get('leaderboards')
  leaderboard(
    @CurrentUser() principal: Principal,
    @Query() query: LeaderboardQueryDto,
  ): Promise<LeaderboardView> {
    return this.leaderboards.get(principal.userId, query.period, query);
  }

  /** Zeyoo challenges running now, and those that ended in the last 30 days. */
  @RequirePermission(Permission.CampaignApply)
  @Get('challenges')
  list(@CurrentUser() principal: Principal): Promise<ChallengeView[]> {
    return this.challenges.listForCreator(principal.userId);
  }

  @Get('challenges/:challengeId')
  get(
    @CurrentUser() principal: Principal,
    @Param('challengeId', ParseUUIDPipe) challengeId: string,
  ): Promise<ChallengeView> {
    return this.challenges.get(challengeId, principal.userId);
  }

  /** A creator's level and badges, as brands see them. */
  @Get('creators/:creatorUserId/achievements')
  achievementsOf(
    @Param('creatorUserId', ParseUUIDPipe) creatorUserId: string,
  ): Promise<AchievementsView> {
    return this.achievements.achievementsOf(creatorUserId);
  }
}
