import { z } from 'zod';

const create = z.object({
  body: z
    .object({
      title: z.string().trim().min(3).max(100),
      description: z.string().trim().max(1000).optional(),
      placeText: z.string().trim().min(2).max(200),
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      startsAt: z.coerce.date(),
      capacity: z.number().int(), // range comes from BusinessRule (MEETUP_CAPACITY_MIN/MAX)
      priceCents: z.number().int().min(0).max(100_000).optional(), // 0 = free (COMM-07)
    })
    .strict(),
});

/** Only what changes. Same names as in create; a new place comes with its point. */
const update = z.object({
  body: z
    .object({
      title: create.shape.body.shape.title.optional(),
      description: z.string().trim().max(1000).nullable().optional(), // empty or null clears it
      placeText: create.shape.body.shape.placeText.optional(),
      lat: create.shape.body.shape.lat.optional(),
      lng: create.shape.body.shape.lng.optional(),
      startsAt: z.coerce.date().optional(),
      capacity: z.number().int().optional(),
      priceCents: create.shape.body.shape.priceCents,
    })
    .strict()
    .refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'Nothing to change' })
    .refine((b) => (b.lat === undefined) === (b.lng === undefined), { message: 'Send lat and lng together', path: ['lat'] }),
});

export const MeetupValidation = { create, update };
