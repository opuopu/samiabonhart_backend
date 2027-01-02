import { z } from 'zod';

const num = (min: number, max: number) =>
  z.coerce.number().min(min).max(max);

const bool = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true');

export const creatorsQuerySchema = z.object({
  lat: num(-90, 90),
  lng: num(-180, 180),
  radiusMi: num(1, 1000).optional(),
  mode: z.enum(['FORME', 'WITHME', 'TEACH']).optional(),
  /** Only creators with an active offer for this goal: chosen by the creator, else read from the offer and their skills. */
  goal: z.enum(['PHOTO', 'REEL', 'TREND', 'VIRAL', 'EDIT', 'BIZ']).optional(),
  minPriceCents: z.coerce.number().int().min(0).optional(),
  maxPriceCents: z.coerce.number().int().min(0).optional(),
  availableNow: bool.optional(),
  minRating: num(0, 5).optional(),
  /** Miles. Narrows the radius for this search. */
  maxDistance: num(1, 1000).optional(),
  trustedOnly: bool.optional(),
  availableToday: bool.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  /** 1 when missing. */
  page: z.coerce.number().int().min(1).max(10_000).optional(),
  /** Plus only: search with no distance limit, nearest first (ignored for free users, and when a distance is given). */
  anywhere: bool.optional(),
  /** Only creators with an active offer in this format. VIDEO and AUDIO also need the creator to have Plus. */
  format: z.enum(['IN_PERSON', 'VIDEO', 'AUDIO']).optional(),
  /** genreIds=id1,id2 (max 20). A creator matches with any of them. Unknown ids match nothing. */
  genreIds: z
    .string()
    .transform((s) => [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))])
    .pipe(z.array(z.string().max(64)).max(20))
    .optional(),
});

export const featuredQuerySchema = creatorsQuerySchema.pick({ lat: true, lng: true, limit: true });

/** GET /creators/remote. No format = video and audio. */
export const remoteQuerySchema = z.object({
  format: z.enum(['VIDEO', 'AUDIO']).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
export type RemoteQuery = z.infer<typeof remoteQuerySchema>;

export const searchQuerySchema = creatorsQuerySchema.extend({
  q: z.string().trim().min(1).max(80),
});

export const smartSearchSchema = z.object({
  q: z.string().trim().min(1).max(200),
  lat: num(-90, 90),
  lng: num(-180, 180),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  radiusMi: num(1, 1000).optional(),
  anywhere: z.boolean().optional(),
});

export type CreatorsQuery = z.infer<typeof creatorsQuerySchema>;
export type SearchQuery = z.infer<typeof searchQuerySchema>;

export const availabilityQuerySchema = z.object({
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
    .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'Not a real date'),
});

export const emptyStateSeenSchema = z.object({
  placeName: z.string().trim().max(120).optional(),
});
