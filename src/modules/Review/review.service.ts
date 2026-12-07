import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { checkContact, CONTACT_BLOCKED_MESSAGE } from '../../lib/contactBlocker';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { refreshTrusted } from '../Trusted/trusted.service';
import { recordViolation } from '../Strike/violation.service';

const clean = async (userId: string, text?: string | null) => {
  const check = checkContact(text);
  if (!check.blocked) return;
  await recordViolation(userId, 'REVIEW_REPLY', check.reasons);
  throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);
};

// One review per side per booking (ADR-0006). The client reviews the creator (counts toward the
// creator rating); the creator reviews the client. The creator answers a review about them with `reply`.
const PERSON = { displayName: true, handle: true, avatarUrl: true } as const;

export const ReviewService = {
  async create(userId: string, input: { bookingId: string; rating: number; chips: string[]; text?: string; tipCents: number }) {
    const booking = await prisma.booking.findUnique({ where: { id: input.bookingId } });
    if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
    const creator = await prisma.creatorProfile.findUnique({ where: { id: booking.creatorId }, select: { userId: true } });
    if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
    const isClient = booking.clientId === userId;
    const isCreator = creator.userId === userId;
    if (!isClient && !isCreator) throw new AppError(httpStatus.FORBIDDEN, 'You are not part of this booking');
    if (booking.status !== 'RELEASED') throw new AppError(httpStatus.BAD_REQUEST, 'You can review after the booking is completed');
    if (await prisma.review.findUnique({ where: { bookingId_authorId: { bookingId: booking.id, authorId: userId } } })) {
      throw new AppError(httpStatus.CONFLICT, 'This booking is already reviewed');
    }
    await clean(userId, input.text);
    const subjectId = isClient ? creator.userId : booking.clientId;
    // Tips only go from client to creator.
    const data = { ...input, tipCents: isClient ? input.tipCents : 0, authorId: userId, subjectId };
    const review = await prisma.$transaction(async (tx) => {
      const r = await tx.review.create({ data });
      if (isClient) {
        await tx.creatorProfile.update({
          where: { id: booking.creatorId },
          data: { ratingSum: { increment: input.rating }, ratingCount: { increment: 1 } },
        });
      }
      return r;
    });
    if (isClient) await refreshTrusted(booking.creatorId);
    tell(subjectId, 'review.new', { bookingId: booking.id, reviewId: review.id }, 'New review', 'You received a new review.');
    return review;
  },

  async reply(userId: string, reviewId: string, reply: string) {
    const review = await prisma.review.findUnique({ where: { id: reviewId } });
    if (!review) throw new AppError(httpStatus.NOT_FOUND, 'Review not found');
    if (review.subjectId !== userId) throw new AppError(httpStatus.FORBIDDEN, 'Only the person reviewed can reply');
    await clean(userId, reply);
    const updated = await prisma.review.update({ where: { id: reviewId }, data: { reply } });
    tell(review.authorId, 'review.reply', { bookingId: review.bookingId, reviewId }, 'Reply to your review', 'The person you reviewed replied.');
    return updated;
  },

  async listForCreator(creatorId: string, page: { skip: number; limit: number }) {
    // Reviews about this creator only (not the creator's reviews of clients).
    const where = { booking: { creatorId }, subject: { creator: { id: creatorId } } };
    const [rows, total] = await Promise.all([
      prisma.review.findMany({ where, orderBy: { createdAt: 'desc' }, skip: page.skip, take: page.limit, include: { author: { select: PERSON }, subject: { select: PERSON } } }),
      prisma.review.count({ where }),
    ]);
    return { rows, total };
  },
};
