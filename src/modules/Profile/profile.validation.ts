import { z } from 'zod';
import { notificationPrefsSchema } from '../../lib/notificationPrefs';
import { SUPPORTED_LANGUAGES } from './profile.constant';

const updateMe = z.object({
  body: z
    .object({
      displayName: z.string().trim().min(1).max(60),
      avatarUrl: z.string().url().max(500).nullable(),
      coverUrl: z.string().url().max(500).nullable(),
      bio: z.string().trim().max(500),
      interests: z.array(z.string().trim().min(1).max(40)).max(20),
      // 0 to 20 active genres (ADR-0022). Active is checked in the service: 400 INVALID_GENRES.
      genreIds: z.array(z.string().min(1).max(64)).max(20).refine((a) => new Set(a).size === a.length, 'Genres must be different'),
      placeName: z.string().trim().max(120),
      homeCity: z.string().trim().max(80),
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .partial()
    .strict()
    .refine((b) => (b.lat === undefined) === (b.lng === undefined), { message: 'Send lat and lng together' }),
});

const addInspiration = z.object({
  body: z
    .object({ key: z.string().min(1).max(300), caption: z.string().trim().max(200).optional() })
    .strict(),
});

const settings = z.object({
  body: z
    .object({
      privateBrowsing: z.boolean().optional(),
      publicProfile: z.boolean().optional(),
      notificationPrefs: notificationPrefsSchema.optional(),
      mapVisibility: z.enum(['EVERYONE', 'BOOKED', 'NOBODY']).optional(),
      distanceUnit: z.enum(['MI', 'KM']).optional(),
      /** Only English is offered for now. */
      language: z.enum(SUPPORTED_LANGUAGES).optional(),
    })
    .strict(),
});

export const ProfileValidation = { updateMe, settings, addInspiration };
