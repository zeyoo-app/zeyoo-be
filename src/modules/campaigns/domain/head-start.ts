import { CreatorLevel, Prisma } from '@prisma/client';

/** How long Elite creators see a private campaign before other invited creators. */
export const HEAD_START_MS = 24 * 60 * 60 * 1000;

export const HEAD_START_LEVELS: CreatorLevel[] = ['ELITE', 'ICON'];

/** Invitations the creator may already see: not waiting out an Elite creator's head start. */
export function visibleInvitation(now = new Date()): Prisma.CampaignInvitationWhereInput {
  return { OR: [{ visibleFrom: null }, { visibleFrom: { lte: now } }] };
}

/**
 * When a creator may see an invitation to a private campaign: 24 hours after the first
 * Elite creator was invited to it. Null = now; nobody waits unless an Elite creator was
 * invited first, so a brand's invitations are never held for no one.
 */
export function headStartEnds(input: {
  hasHeadStart: boolean;
  firstHeadStartInviteAt: Date | null;
  now: Date;
}): Date | null {
  if (input.hasHeadStart || !input.firstHeadStartInviteAt) return null;
  const ends = new Date(input.firstHeadStartInviteAt.getTime() + HEAD_START_MS);
  return ends > input.now ? ends : null;
}
