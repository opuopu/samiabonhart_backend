import { z } from 'zod';
import { attachmentsField } from '../Attachment/attachment.validation';
import { REPORT_REASONS } from './report.constant';

export const createReportSchema = z.object({
  body: z
    .object({
      targetUserId: z.string().uuid().optional(),
      bookingId: z.string().uuid().optional(),
      reviewId: z.string().uuid().optional(),
      reason: z.enum(REPORT_REASONS),
      details: z.string().max(1000).optional(),
      attachments: attachmentsField,
    })
    .refine((b) => b.targetUserId || b.reviewId || b.bookingId, { message: 'Give targetUserId, bookingId or reviewId' }),
});
