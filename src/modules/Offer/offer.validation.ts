import { z } from 'zod';

const base = z.object({
  title: z.string().trim().min(1).max(80),
  mode: z.enum(['FORME', 'WITHME', 'TEACH']),
  goals: z.array(z.enum(['PHOTO', 'REEL', 'TREND', 'VIRAL', 'EDIT', 'BIZ'])).max(10).default([]),
  durationMin: z.number().int().min(15).max(24 * 60),
  priceCents: z.number().int().positive(), // integer cents; minimum comes from BusinessRule
  active: z.boolean().optional(),
});

const create = z.object({ body: base.strict() });
const update = z.object({ body: base.partial().strict() });

export const OfferValidation = { create, update };
