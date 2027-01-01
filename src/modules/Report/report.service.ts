import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { checkContact, contactBlocked } from '../../lib/contactBlocker';
import { prisma } from '../../lib/prisma';
import { classifyReportLater } from '../AiTools/aiTools.service';

/**
 * You can only report people you booked or messaged (messages only exist inside bookings),
 * so a shared booking in either direction is the test.
 */
export async function canReport(reporterId: string, targetId: string, bookingId?: string): Promise<boolean> {
  if (reporterId === targetId) return false;
  const pair = [
    { clientId: reporterId, creator: { userId: targetId } },
    { clientId: targetId, creator: { userId: reporterId } },
  ];
  const n = await prisma.booking.count({
    where: { OR: pair, ...(bookingId ? { id: bookingId } : {}) },
  });
  return n > 0;
}

/**
 * REV-02: anyone signed in can report a review they can see, except their own. The report targets
 * the review's author. A second open report from the same person returns the first one.
 */
async function reportReview(reporterId: string, input: { reviewId: string; reason: string; details?: string }) {
  const review = await prisma.review.findUnique({ where: { id: input.reviewId }, select: { id: true, authorId: true, bookingId: true } });
  if (!review) throw new AppError(httpStatus.NOT_FOUND, 'Review not found');
  if (review.authorId === reporterId) throw new AppError(httpStatus.BAD_REQUEST, 'You cannot report your own review');
  if (input.details && checkContact(input.details).blocked) throw new AppError(httpStatus.BAD_REQUEST, contactBlocked('in a report'));
  const open = await prisma.report.findFirst({ where: { reporterId, reviewId: review.id, status: { in: ['OPEN', 'REVIEWING'] } } });
  if (open) return open;
  const report = await prisma.report.create({
    data: {
      reporterId,
      targetUserId: review.authorId,
      bookingId: review.bookingId,
      reviewId: review.id,
      reason: input.reason,
      details: input.details,
    },
  });
  classifyReportLater(report.id);
  return report;
}

/** With only a booking, the report is about the other side of it. 404 for anyone who is not part of the booking. */
async function otherSide(reporterId: string, bookingId: string): Promise<string> {
  const b = await prisma.booking.findUnique({ where: { id: bookingId }, select: { clientId: true, creatorId: true } });
  const creator = b && (await prisma.creatorProfile.findUnique({ where: { id: b.creatorId }, select: { userId: true } }));
  if (b && creator && b.clientId === reporterId) return creator.userId;
  if (b && creator && creator.userId === reporterId) return b.clientId;
  throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
}

export const ReportService = {
  async create(reporterId: string, input: { targetUserId?: string; bookingId?: string; reviewId?: string; reason: string; details?: string }) {
    if (input.reviewId) return reportReview(reporterId, { reviewId: input.reviewId, reason: input.reason, details: input.details });
    if (!input.targetUserId && !input.bookingId) throw new AppError(httpStatus.BAD_REQUEST, 'Give targetUserId, bookingId or reviewId');
    const targetUserId = input.targetUserId ?? (await otherSide(reporterId, input.bookingId as string));
    if (!(await canReport(reporterId, targetUserId, input.bookingId))) {
      throw new AppError(httpStatus.FORBIDDEN, 'You can only report people you booked or messaged');
    }
    if (input.details && checkContact(input.details).blocked) throw new AppError(httpStatus.BAD_REQUEST, contactBlocked('in a report'));
    // The question after a call may be answered more than once for the same booking.
    if (input.bookingId && !input.details) {
      const same = await prisma.report.findFirst({
        where: { reporterId, targetUserId, bookingId: input.bookingId, reason: input.reason, reviewId: null, status: { in: ['OPEN', 'REVIEWING'] } },
      });
      if (same) return same;
    }
    const report = await prisma.report.create({
      data: {
        reporterId,
        targetUserId,
        bookingId: input.bookingId,
        reason: input.reason,
        details: input.details,
      },
    });
    classifyReportLater(report.id);
    return report;
  },
};
