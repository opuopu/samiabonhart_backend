import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { checkContact, CONTACT_BLOCKED_MESSAGE } from '../../lib/contactBlocker';
import { prisma } from '../../lib/prisma';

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

export const ReportService = {
  async create(reporterId: string, input: { targetUserId: string; bookingId?: string; reason: string; details?: string }) {
    if (!(await canReport(reporterId, input.targetUserId, input.bookingId))) {
      throw new AppError(httpStatus.FORBIDDEN, 'You can only report people you booked or messaged');
    }
    if (input.details && checkContact(input.details).blocked) throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);
    return prisma.report.create({
      data: {
        reporterId,
        targetUserId: input.targetUserId,
        bookingId: input.bookingId,
        reason: input.reason,
        details: input.details,
      },
    });
  },
};
