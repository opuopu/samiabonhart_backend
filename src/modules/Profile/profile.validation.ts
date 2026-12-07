import { z } from 'zod';
import { NOTIFICATION_KEYS } from './profile.constant';

const updateMe = z.object({
  body: z
    .object({
      displayName: z.string().trim().min(1).max(60),
      avatarUrl: z.string().url().max(500).nullable(),
      bio: z.string().trim().max(500),
      interests: z.array(z.string().trim().min(1).max(40)).max(20),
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

const prefs = Object.fromEntries(NOTIFICATION_KEYS.map((k) => [k, z.boolean().optional()]));

const settings = z.object({
  body: z
    .object({ privateBrowsing: z.boolean().optional(), publicProfile: z.boolean().optional(), notificationPrefs: z.object(prefs).strict().optional() })
    .strict(),
});

export const ProfileValidation = { updateMe, settings, addInspiration };
