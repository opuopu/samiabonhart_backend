import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { refreshTrusted } from '../Trusted/trusted.service';

// Note: the Review table holds one row per booking (bookingId is unique, no author column),
// so only the client's review of the creator is stored. The creator answers with `reply`.
export const ReviewService = {
  async create(userId: string, input: { bookingId: string; rating: number; chips: string[]; text?: string; tipCents: number }) {
    const booking = await prisma.booking.findUnique({ where: { id: input.bookingId } });
    if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
    if (booking.clientId !== userId) throw new AppError(httpStatus.FORBIDDEN, 'Only the client can review this booking');
    if (booking.status !== 'RELEASED') throw new AppError(httpStatus.BAD_REQUEST, 'You can review after the booking is completed');
    if (await prisma.review.findUnique({ where: { bookingId: booking.id } })) {
      throw new AppError(httpStatus.CONFLICT, 'This booking is already reviewed');
    }
    // TODO: run input.text through src/lib/contactBlocker.ts once it exists (R8).
    const review = await prisma.$transaction(async (tx) => {
      const r = await tx.review.create({ data: input });
      await tx.creatorProfile.update({
        where: { id: booking.creatorId },
        data: { ratingSum: { increment: input.rating }, ratingCount: { increment: 1 } },
      });
      return r;
    });
    await refreshTrusted(booking.creatorId);
    return review;
  },

  async reply(userId: string, reviewId: string, reply: string) {
    const review = await prisma.review.findUnique({
      where: { id: reviewId },
      include: { booking: { include: { creator: { select: { userId: true } } } } },
    });
    if (!review) throw new AppError(httpStatus.NOT_FOUND, 'Review not found');
    if (review.booking.creator.userId !== userId) throw new AppError(httpStatus.FORBIDDEN, 'Only the creator can reply');
    // TODO: run reply through src/lib/contactBlocker.ts once it exists (R8).
    return prisma.review.update({ where: { id: reviewId }, data: { reply } });
  },

  async listForCreator(creatorId: string, page: { skip: number; limit: number }) {
    const where = { booking: { creatorId } };
    const [rows, total] = await Promise.all([
      prisma.review.findMany({ where, orderBy: { createdAt: 'desc' }, skip: page.skip, take: page.limit }),
      prisma.review.count({ where }),
    ]);
    return { rows, total };
  },
};
