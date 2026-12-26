import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const title = z.string().trim().min(2).max(140);
const notes = z.string().trim().max(1_000);

export const addSourceSchema = z
  .object({
    title,
    notes: notes.optional(),
    /** A video uploaded with purpose SOURCE. */
    assetId: z.string().uuid().optional(),
    /** Or a link: a video file is copied into Zeyoo, any other page opens in a browser. */
    url: z.string().url().max(2_048).optional(),
  })
  .refine((value) => Boolean(value.assetId) !== Boolean(value.url), {
    message: 'Upload a video or add a link.',
    path: ['url'],
  });

export const updateSourceSchema = z.object({ title, notes: notes.nullable() }).partial();

export const findClipsSchema = z.object({ language: z.enum(['ar', 'en']).default('ar') });

export const MANUAL_CLIP_SECONDS = { min: 5, max: 90 } as const;

const captionStyle = z.enum(['NONE', 'CLASSIC', 'BOLD', 'HIGHLIGHT']);
const seconds = z
  .number()
  .nonnegative()
  .max(24 * 60 * 60);

export const cutClipSchema = z.object({
  startSeconds: seconds,
  endSeconds: seconds,
  title: z.string().trim().max(140).optional(),
});

export const editClipSchema = z
  .object({
    startSeconds: seconds,
    endSeconds: seconds,
    title: z.string().trim().max(140),
    postCaption: z.string().trim().max(2_200),
    captionStyle,
    /** Fixed words, found by when they are said; an empty text hides the word. */
    words: z.array(z.object({ start: seconds, text: z.string().trim().max(60) })).max(400),
  })
  .partial();

export const listClipsQuerySchema = z.object({ campaignId: z.string().uuid().optional() });

export const blockSourceSchema = z.object({ reason: z.string().trim().min(3).max(300) });

export class AddSourceDto extends createZodDto(addSourceSchema) {}
export class UpdateSourceDto extends createZodDto(updateSourceSchema) {}
export class FindClipsDto extends createZodDto(findClipsSchema) {}
export class CutClipDto extends createZodDto(cutClipSchema) {}
export class EditClipDto extends createZodDto(editClipSchema) {}
export class ListClipsQueryDto extends createZodDto(listClipsQuerySchema) {}
export class BlockSourceDto extends createZodDto(blockSourceSchema) {}
