import { z } from 'zod';
import { MIN_TIP_CENTS } from '../Payment/payment.tips';

export const createReviewSchema = z.object({
  body: z.object({
    bookingId: z.string().uuid(),
    rating: z.number().int().min(1).max(5),
    chips: z.array(z.string().max(40)).max(10).default([]),
    text: z.string().max(1000).optional(),
    // PAY-07: paid after the review through POST /payments/tips.
    tipCents: z
      .number()
      .int()
      .min(0)
      .max(50_000, 'A tip can be at most $500')
      .default(0)
      .refine((v) => v === 0 || v >= MIN_TIP_CENTS, 'A tip must be at least 0.50'),
  }),
});

export const replyReviewSchema = z.object({
  body: z.object({ reply: z.string().min(1).max(500) }),
});
