import { z } from 'zod';

const name = z.string().trim().min(2).max(40);
const synonyms = z
  .array(z.string().trim().toLowerCase().min(2).max(40))
  .max(30)
  .transform((list) => [...new Set(list)]);
const position = z.number().int().min(0).max(100000);

export const GenreValidation = {
  create: z.object({ body: z.object({ name, synonyms: synonyms.optional() }).strict() }),
  update: z.object({
    body: z
      .object({ name: name.optional(), synonyms: synonyms.optional(), position: position.optional(), active: z.boolean().optional() })
      .strict()
      .refine((b) => Object.keys(b).length > 0, 'Nothing to change'),
  }),
};
