import { z } from 'zod';
import { GearCamera } from '../../../generated/prisma/client';
import { CREATOR_LEVELS, GEAR_EXTRAS, PROFILE_STYLES } from './creatorProfile.constant';

export const WEEK_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

const hhmm = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'Use 24-hour HH:MM');
const toMin = (v: string) => Number(v.split(':')[0]) * 60 + Number(v.split(':')[1]);

const windowSchema = z.object({ start: hhmm, end: hhmm }).strict().refine((w) => toMin(w.end) > toMin(w.start), {
  message: 'End must be after start',
});

/** One day: up to 4 hour ranges that do not overlap. An empty list means closed. */
const dayWindows = z.array(windowSchema).max(4).refine(
  (ws) => {
    const sorted = [...ws].sort((a, b) => toMin(a.start) - toMin(b.start));
    return sorted.every((w, i) => i === 0 || toMin(w.start) >= toMin(sorted[i - 1].end));
  },
  { message: 'Hours must not overlap' },
);

const isZone = (z0: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: z0 });
    return true;
  } catch {
    return false;
  }
};

/** CreatorProfile.availability JSON: { timezone?, weekly?: { mon: [{ start, end }], ... } } (read by Discovery slots). */
export const availabilitySchema = z
  .object({
    timezone: z.string().max(64).refine(isZone, 'Unknown time zone'),
    weekly: z.object(Object.fromEntries(WEEK_DAYS.map((d) => [d, dayWindows.optional()])) as Record<(typeof WEEK_DAYS)[number], z.ZodOptional<typeof dayWindows>>).strict(),
  })
  .partial()
  .strict();

const fields = {
  displayName: z.string().trim().min(1).max(60),
  bio: z.string().max(1000),
  city: z.string().trim().max(80),
  skills: z.array(z.string().trim().min(1).max(40)).max(15),
  languages: z.array(z.string().trim().min(1).max(40)).max(10),
  // "What do you make?" level (setup step 2).
  level: z.enum(CREATOR_LEVELS).nullable(),
  // Older app versions send one gearCamera; newer ones send gearCameras.
  gearCamera: z.nativeEnum(GearCamera),
  gearCameras: z.array(z.nativeEnum(GearCamera)).min(1).max(20).transform((a) => [...new Set(a)]),
  gearCameraOther: z.string().trim().min(1).max(80).nullable(),
  // The gear description.
  gearModel: z.string().trim().min(1).max(200),
  gear: z.array(z.enum(GEAR_EXTRAS)).max(20).transform((a) => [...new Set(a)]),
  travelRadiusMi: z.number().int().min(0).max(100),
  availability: availabilitySchema,
  // Vacation mode (CRTR-09): hidden from discovery and no new requests until this time. null = back from vacation.
  vacationUntil: z.string().datetime().nullable().refine((v) => v === null || new Date(v).getTime() > Date.now(), 'Vacation end must be in the future'),
  profileStyle: z.enum(PROFILE_STYLES),
  // 1 to 5 active genres, all different (ADR-0022). Active is checked in the service: 400 INVALID_GENRES.
  genreIds: z.array(z.string().min(1).max(64)).min(1).max(5).refine((a) => new Set(a).size === a.length, 'Genres must be different'),
};

type TGearStep = { gear?: unknown; gearCamera?: GearCamera; gearCameras?: GearCamera[]; gearCameraOther?: string | null; gearModel?: string };

/** Sending any gear field is the gear step: a camera and a description are then both required, and OTHER needs its name. */
const gearStep = (b: TGearStep, ctx: z.RefinementCtx) => {
  if ([b.gear, b.gearCamera, b.gearCameras, b.gearCameraOther, b.gearModel].every((v) => v === undefined)) return;
  const fail = (key: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message });
  const cameras = b.gearCameras ?? (b.gearCamera ? [b.gearCamera] : []);
  if (cameras.length === 0) fail('gearCameras', 'Choose at least one camera');
  if (b.gearModel === undefined) fail('gearModel', 'Describe your gear');
  if (cameras.includes('OTHER') && !b.gearCameraOther) fail('gearCameraOther', 'Enter your other camera');
};

const create = z.object({ body: z.object(fields).partial().required({ displayName: true }).strict().superRefine(gearStep) });
const update = z.object({ body: z.object(fields).partial().strict().superRefine(gearStep) });
const online = z.object({ body: z.object({ online: z.boolean() }).strict() });

const notifyOnOpen = z.object({ body: z.object({ on: z.boolean() }).strict() });

export const CreatorProfileValidation = { create, update, online, notifyOnOpen };
