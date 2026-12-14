import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { brandNoteSchema } from './outreach.dto';

// A brand invites a creator either by email or, from the creator directory, by id.
// Creators on Zeyoo get the templated invitation; an email that has no Zeyoo account
// gets the one email invite allowed. `note` fills {brand_note} (300 characters, no
// contact details or outside links).
export const inviteCreatorSchema = z
  .object({
    creatorEmail: z.string().email().optional(),
    creatorUserId: z.string().uuid().optional(),
    note: brandNoteSchema.optional(),
  })
  .refine((value) => Boolean(value.creatorEmail) !== Boolean(value.creatorUserId), {
    message: 'Provide either creatorEmail or creatorUserId.',
    path: ['creatorEmail'],
  });

export class InviteCreatorDto extends createZodDto(inviteCreatorSchema) {}
