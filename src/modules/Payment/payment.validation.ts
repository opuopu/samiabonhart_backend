import { z } from 'zod';
import { MIN_TIP_CENTS } from './payment.tips';

export const tipSchema = z.object({
  body: z.object({ bookingId: z.string().uuid() }),
});

/** `tipCents` adds a tip to a review that had none, or changes one that is not paid yet. */
export const startTipSchema = z.object({
  body: z.object({
    bookingId: z.string().uuid(),
    tipCents: z.number().int().min(MIN_TIP_CENTS, 'A tip must be at least 0.50').max(50_000, 'A tip can be at most $500').optional(),
  }),
});
