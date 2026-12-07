import { z } from 'zod';

export const createReviewSchema = z.object({
  body: z.object({
    bookingId: z.string().uuid(),
    rating: z.number().int().min(1).max(5),
    chips: z.array(z.string().max(40)).max(10).default([]),
    text: z.string().max(1000).optional(),
    tipCents: z.number().int().min(0).default(0),
  }),
});

export const replyReviewSchema = z.object({
  body: z.object({ reply: z.string().min(1).max(500) }),
});
