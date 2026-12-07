import { z } from 'zod';

const goal = z.enum(['PHOTO', 'REEL', 'TREND', 'VIRAL', 'EDIT', 'BIZ']);

export const ideaCreate = z.object({
  body: z.object({
    title: z.string().min(1).max(200),
    body: z.string().min(1).max(5000),
    imageKey: z.string().max(300).nullable().optional(),
    goal: goal.nullable().optional(),
    published: z.boolean().optional(),
    order: z.number().int().optional(),
  }),
});
export const ideaUpdate = z.object({ body: ideaCreate.shape.body.partial() });

const perkBody = z.object({
  partner: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  code: z.string().max(80).nullable().optional(),
  url: z.string().url().nullable().optional(),
  published: z.boolean().optional(),
  expiresAt: z.coerce.date().nullable().optional(),
});
export const perkCreate = z.object({ body: perkBody });
export const perkUpdate = z.object({ body: perkBody.partial() });

export const legalUpdate = z.object({
  body: z.object({
    title: z.string().min(1).max(200).optional(),
    body: z.string().min(1).optional(),
    version: z.string().min(1).max(40).optional(),
    published: z.boolean().optional(),
  }),
});
export const legalCreate = z.object({
  body: z.object({
    slug: z.string().regex(/^[a-z0-9-]+$/).min(2).max(60),
    title: z.string().min(1).max(200),
    body: z.string().min(1),
    version: z.string().min(1).max(40),
    published: z.boolean().optional(),
  }),
});
