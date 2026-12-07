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

export const MeetupValidation = { create };
