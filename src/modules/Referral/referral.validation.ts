import { z } from 'zod';

const code = z.string().trim().min(2).max(40);

export const ReferralValidation = {
  redeem: z.object({ body: z.object({ code }) }),
  checkQuery: z.object({ code }),
  quoteQuery: z.object({
    creatorId: z.string().min(1).max(64),
    priceCents: z.string().regex(/^\d{1,9}$/, 'Price must be whole cents').transform(Number),
  }),
  setActive: z.object({ body: z.object({ active: z.boolean() }).strict() }),
};
