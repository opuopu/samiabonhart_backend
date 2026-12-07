import { z } from 'zod';

const fields = {
  title: z.string().trim().min(3).max(100),
  placeText: z.string().trim().min(2).max(200),
  startsAt: z.coerce.date(),
  durationMin: z.number().int().min(15).max(24 * 60),
  seats: z.number().int().min(1), // upper bound: BusinessRule WORKSHOP_SEATS_MAX
  priceCents: z.number().int().min(0).max(1_000_000), // 0 = free
  learn: z.array(z.string().trim().min(1).max(120)).max(10),
};

const create = z.object({
  body: z.object({ ...fields, learn: fields.learn.optional() }).strict(),
});

const update = z.object({
  body: z
    .object(fields)
    .partial()
    .strict()
    .refine((b) => Object.keys(b).length > 0, 'Nothing to change'),
});

export const WorkshopValidation = { create, update };
