import { z } from 'zod';

const text = z.string().trim().min(1).max(4000);

export const createTicketSchema = z.object({
  body: z.object({ subject: z.string().trim().min(1).max(120), message: text, bookingId: z.string().uuid().optional() }),
});
export const ticketMessageSchema = z.object({ body: z.object({ text }) });
export const ticketReplySchema = z.object({ body: z.object({ text }) });
export const ticketStatusSchema = z.object({ body: z.object({ status: z.enum(['OPEN', 'ANSWERED', 'CLOSED']) }) });
