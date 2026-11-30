import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

// Which client opened the hosted Stripe page: decides where Stripe sends the person back.
const returnClient = z.enum(['web', 'app']).default('web');

// Zeyoo Perks is the only plan; `planKey` is accepted for older clients and ignored.
export const subscribeSchema = z.object({
  planKey: z.literal('perks').optional(),
  client: returnClient,
});

export class SubscribeDto extends createZodDto(subscribeSchema) {}

export const hostedFlowSchema = z.object({ client: returnClient });

/** Body of a request that opens a hosted Stripe page; the body itself is optional. */
export class HostedFlowDto extends createZodDto(hostedFlowSchema) {}
