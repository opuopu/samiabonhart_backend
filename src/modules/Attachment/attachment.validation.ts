import { z } from 'zod';

export const ATTACHMENTS_MAX = 4;

/** Files sent with a message, ticket or report: the key from /uploads/presign and the name the person sees. */
export const attachmentsField = z
  .array(z.object({ key: z.string().min(1).max(300), name: z.string().trim().max(255).default('') }))
  .max(ATTACHMENTS_MAX, `You can add up to ${ATTACHMENTS_MAX} files`)
  .default([]);

export type TSentFile = { key: string; name?: string };
