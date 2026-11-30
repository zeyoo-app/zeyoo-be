import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const voucherStatusQuerySchema = z.object({
  status: z.enum(['ACTIVE', 'REDEEMED', 'EXPIRED', 'VOID']).optional(),
});
export class VoucherStatusQueryDto extends createZodDto(voucherStatusQuerySchema) {}

export const voucherLookupQuerySchema = z.object({
  code: z.string().trim().min(4).max(32),
});
export class VoucherLookupQueryDto extends createZodDto(voucherLookupQuerySchema) {}
