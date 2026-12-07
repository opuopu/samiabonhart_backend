import { z } from 'zod';

const requestBody = z.object({
  offerId: z.string().uuid(),
  startsAt: z.string().datetime({ offset: true }),
  whereKind: z.enum(['MY_LOCATION', 'MEET_HALFWAY', 'CREATOR_SPOT', 'VIDEO_CALL']),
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

const deliverBody = z.object({
  files: z
    .array(z.object({ fileUrl: z.string().url(), previewUrl: z.string().url().optional() }))
    .max(50)
    .optional(),
});

export const BookingValidation = {
  request: z.object({ body: requestBody }),
  checkIn: z.object({ body: z.object({ code: z.string().regex(/^\d{4}$/, 'Code is 4 digits') }) }),
  deliver: z.object({ body: deliverBody }),
  report: z.object({ body: z.object({ reason: z.string().min(3).max(1000) }) }),
};

export type TRequestInput = z.infer<typeof requestBody>;
export type TDeliverInput = z.infer<typeof deliverBody>;
