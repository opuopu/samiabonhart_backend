import { z } from 'zod';
import { DELIVERY_MAX_FILES } from '../Upload/upload.constant';
import { creatorCancelBody } from './booking.cancelReason';
import { ARRIVAL_MINUTES } from './booking.constant';

const startsAt = z.string().datetime({ offset: true });

const requestFields = z.object({
  offerId: z.string().uuid(),
  kind: z.enum(['NOW', 'SCHEDULED']).default('SCHEDULED'),
  /** Required for SCHEDULED, ignored for NOW. */
  startsAt: startsAt.optional(),
  /** NOW only: ask another creator in the client's own open request. */
  groupId: z.string().uuid().optional(),
  /** Required for in-person offers (checked by the service, which knows the offer); ignored for remote ones. */
  whereKind: z.enum(['MY_LOCATION', 'MEET_HALFWAY', 'CREATOR_SPOT', 'VIDEO_CALL']).optional(),
  placeText: z.string().max(300).optional(),
  platforms: z.array(z.string().max(40)).max(10).optional(),
  vibes: z.array(z.string().max(40)).max(10).optional(),
  brief: z.string().max(1000).optional(),
  portfolioConsent: z.boolean().optional(),
  // R3: policy + keep-it-in-the-app checkbox is required to pay.
  agree: z.literal(true, { errorMap: () => ({ message: 'You must accept the booking policy' }) }),
  useCredit: z.boolean().optional(),
  promoCode: z.string().min(2).max(40).optional(),
});

const requestBody = requestFields.superRefine((b, ctx) => {
  if (b.kind === 'SCHEDULED' && !b.startsAt) ctx.addIssue({ code: 'custom', path: ['startsAt'], message: 'Please choose a start time' });
  if (b.kind === 'SCHEDULED' && b.groupId) ctx.addIssue({ code: 'custom', path: ['groupId'], message: 'Only a request for now can be sent to another creator' });
});

/** GET /bookings/response-window */
export const windowQuery = z
  .object({ kind: z.enum(['NOW', 'SCHEDULED']), startsAt: startsAt.optional() })
  .refine((q) => q.kind === 'NOW' || !!q.startsAt, { path: ['startsAt'], message: 'Please choose a start time' });

/** Body of accept. Checked by the service, because only a NOW booking needs it. */
export const arrivalMinutes = z.number().int().min(ARRIVAL_MINUTES.min).max(ARRIVAL_MINUTES.max);

const deliverBody = z.object({
  files: z
    .array(z.object({ fileUrl: z.string().url(), previewUrl: z.string().url().optional() }))
    .max(DELIVERY_MAX_FILES, `You can deliver up to ${DELIVERY_MAX_FILES} files`)
    .optional(),
  /** To the client, shown with this round of files. */
  note: z.string().trim().max(1000).optional(),
});

export const CHANGE_REASONS = ['EDIT', 'LENGTH', 'MUSIC', 'CROP', 'OTHER'] as const;

const changeBody = z.object({
  reason: z.enum(CHANGE_REASONS),
  details: z.string().trim().min(1).max(1000),
});

export const BookingValidation = {
  request: z.object({ body: requestBody }),
  checkIn: z.object({ body: z.object({ code: z.string().regex(/^\d{4}$/, 'Code is 4 digits') }) }),
  // The creator must say they are at the agreed place; the answer is kept in the booking event.
  clientNoShow: z.object({ body: z.object({ atPlace: z.literal(true, { errorMap: () => ({ message: 'Confirm that you are at the agreed place' }) }) }) }),
  creatorCancel: z.object({ body: creatorCancelBody }),
  deliver: z.object({ body: deliverBody }),
  report: z.object({ body: z.object({ reason: z.string().min(3).max(1000) }) }),
  requestChange: z.object({ body: changeBody }),
};

export type TRequestInput = z.infer<typeof requestBody>;
export type TDeliverInput = z.infer<typeof deliverBody>;
export type TChangeInput = z.infer<typeof changeBody>;
