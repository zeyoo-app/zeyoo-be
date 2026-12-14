import { BadRequestException, Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { OutreachMessageKind } from '@prisma/client';
import { Permission, RequirePermission } from '@platform/rbac';
import { OutreachService, OutreachThread } from '../services/outreach.service';

const KINDS = Object.values(OutreachMessageKind);
const UUID = /^[0-9a-f-]{36}$/i;

function optionalUuid(value: string | undefined, label: string): string | undefined {
  if (!value) return undefined;
  if (!UUID.test(value)) throw new BadRequestException(`Invalid ${label}.`);
  return value;
}

function positive(value: string | undefined, fallback: number, max: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
}

/** Every outreach message and offer, for staff handling disputes (spec §9 records). */
@ApiTags('admin')
@ApiBearerAuth()
@RequirePermission(Permission.AdminAccess, Permission.AdminTrust)
@Controller('admin/outreach')
export class AdminOutreachController {
  constructor(private readonly outreach: OutreachService) {}

  @Get('messages')
  messages(
    @Query('organizationId') organizationId?: string,
    @Query('campaignId') campaignId?: string,
    @Query('creatorUserId') creatorUserId?: string,
    @Query('kind') kind?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ): ReturnType<OutreachService['listMessagesForStaff']> {
    if (kind && !KINDS.includes(kind as OutreachMessageKind)) {
      throw new BadRequestException('Unknown message kind.');
    }
    return this.outreach.listMessagesForStaff({
      organizationId: optionalUuid(organizationId, 'organization'),
      campaignId: optionalUuid(campaignId, 'campaign'),
      creatorUserId: optionalUuid(creatorUserId, 'creator'),
      kind: (kind || undefined) as OutreachMessageKind | undefined,
      page: positive(page, 1, 10_000),
      pageSize: positive(pageSize, 25, 100),
    });
  }

  @Get('threads/:invitationId')
  thread(@Param('invitationId', ParseUUIDPipe) invitationId: string): Promise<OutreachThread> {
    return this.outreach.getForStaff(invitationId);
  }
}
