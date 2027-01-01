import { z } from 'zod';
import { MIN_TIP_CENTS } from './payment.tips';

export const tipSchema = z.object({
  body: z.object({ bookingId: z.string().uuid() }),
});

/** `tipCents` only for a tip added after a review that had none. */
export const startTipSchema = z.object({
  body: z.object({
    bookingId: z.string().uuid(),
    tipCents: z.number().int().min(MIN_TIP_CENTS, 'A tip must be at least 0.50').max(50_000, 'A tip can be at most $500').optional(),
  }),
});
