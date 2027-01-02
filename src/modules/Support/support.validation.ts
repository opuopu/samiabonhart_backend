import { z } from 'zod';
import { attachmentsField } from '../Attachment/attachment.validation';

const text = z.string().trim().min(1).max(4000);

export const createTicketSchema = z.object({
  body: z.object({ subject: z.string().trim().min(1).max(120), message: text, bookingId: z.string().uuid().optional(), attachments: attachmentsField }),
});
export const ticketMessageSchema = z.object({
  body: z
    .object({ text: z.string().trim().max(4000).default(''), attachments: attachmentsField })
    .refine((b) => b.text || b.attachments.length, { message: 'Write a message or add a file', path: ['text'] }),
});
export const ticketReplySchema = z.object({ body: z.object({ text }) });
export const ticketStatusSchema = z.object({ body: z.object({ status: z.enum(['OPEN', 'ANSWERED', 'CLOSED']) }) });
