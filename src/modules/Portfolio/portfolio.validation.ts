import { z } from 'zod';

const add = z.object({
  body: z.object({ mediaUrl: z.string().url().max(500), kind: z.enum(['IMAGE', 'VIDEO', 'PDF']) }).strict(),
});
const sort = z.object({ body: z.object({ sort: z.number().int().min(0).max(1000) }).strict() });

export const PortfolioValidation = { add, sort };
