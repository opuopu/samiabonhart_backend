import { z } from 'zod';

export const sendSchema = z.object({
  body: z.object({ conversationId: z.string().uuid().optional(), text: z.string().trim().min(1).max(1000) }),
});
export const handoffSchema = z.object({
  body: z.object({
    conversationId: z.string().uuid().optional(),
    bookingId: z.string().uuid().optional(),
    message: z.string().trim().min(1).max(4000).optional(),
  }),
});
