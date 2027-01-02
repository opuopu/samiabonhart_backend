import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { checkContact, contactBlocked } from '../../lib/contactBlocker';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { hiddenByBlock } from '../Block/block.hides';
import { isLive } from '../CreatorProfile/creatorLive';
import { hiddenUrls } from '../Moderation/moderation.service';
import { reportedReviews } from '../Report/report.mine';
import { refreshTrusted } from '../Trusted/trusted.service';
import { recordViolation } from '../Strike/violation.service';
import { repliedReview, REVIEW_SELECT, reviewFor } from './review.view';

const clean = async (userId: string, text?: string | null) => {
  const check = checkContact(text);
  if (!check.blocked) return;
  await recordViolation(userId, 'REVIEW_REPLY', check.reasons);
  throw new AppError(httpStatus.BAD_REQUEST, contactBlocked('in a review'));
};

// One review per side per booking (ADR-0006). The client reviews the creator (counts toward the
// creator rating); the creator reviews the client. The creator answers a review about them with `reply`.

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
    return repliedReview(updated);
  },

  /** Reviews about this creator only (not the creator's reviews of clients). Others see them while the creator is live, like the rest of the page. */
  async listForCreator(viewerId: string, creatorId: string, page: { skip: number; limit: number }) {
    const creator = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { userId: true, status: true, idStatus: true, payoutReady: true, marketOpen: true } });
    if (!creator || (await hiddenByBlock(viewerId, creator.userId))) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
    if (creator.userId !== viewerId && !isLive(creator)) return { rows: [], total: 0 };
    const where = { booking: { creatorId }, subject: { creator: { id: creatorId } } };
    const [rows, total] = await Promise.all([
      prisma.review.findMany({ where, orderBy: { createdAt: 'desc' }, skip: page.skip, take: page.limit, select: REVIEW_SELECT }),
      prisma.review.count({ where }),
    ]);
    const [hiddenPhotos, reported] = await Promise.all([hiddenUrls(rows.map((r) => r.author.avatarUrl)), reportedReviews(viewerId, rows.map((r) => r.id))]);
    return { rows: rows.map((r) => reviewFor(viewerId, r, { hiddenPhotos, reported })), total };
  },
};
