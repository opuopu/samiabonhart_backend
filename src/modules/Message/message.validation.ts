import { z } from 'zod';
import { attachmentsField } from '../Attachment/attachment.validation';
import { MAX_MESSAGE_LENGTH } from './message.constant';

export const sendMessageSchema = z.object({
  body: z
    .object({ body: z.string().trim().max(MAX_MESSAGE_LENGTH).default(''), attachments: attachmentsField })
    .refine((b) => b.body || b.attachments.length, { message: 'Write a message or add a file', path: ['body'] }),
});

export const listMessagesQuery = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export const startConversationSchema = z.object({
  body: z.object({ creatorId: z.string().uuid() }),
});

export const translateSchema = z.object({
  body: z.object({ target: z.string().trim().min(2).max(12).optional() }).optional().default({}),
});

export const messageAheadSchema = z.object({
  body: z.object({
    creatorId: z.string().uuid(),
    text: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
  }),
});
