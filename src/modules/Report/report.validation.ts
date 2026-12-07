import { z } from 'zod';
import { REPORT_REASONS } from './report.constant';

export const createReportSchema = z.object({
  body: z
    .object({
      targetUserId: z.string().uuid().optional(),
      bookingId: z.string().uuid().optional(),
      reviewId: z.string().uuid().optional(),
      reason: z.enum(REPORT_REASONS),
      details: z.string().max(1000).optional(),
    })
    .refine((b) => b.targetUserId || b.reviewId, { message: 'Give targetUserId or reviewId' }),
});
