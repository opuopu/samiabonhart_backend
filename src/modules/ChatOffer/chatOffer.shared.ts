import httpStatus from 'http-status';
import type { ChatOffer, Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { isBlockedEitherWay } from '../Message/message.service';

// Chat offers (ADR-0020). Lock order everywhere: booking (the payment), then chat offer, then creator.

type Db = Prisma.TransactionClient;

export const conflict = (message: string) => new AppError(httpStatus.CONFLICT, message);
export const notOpen = () => conflict('This offer is not open any more');
export const PAYING = 'This offer is being paid right now. Please try again in a moment';

const HOUR = 3_600_000;
/** Longest session a creator can sell, so older bookings cannot overlap. */
const LONGEST_MS = 24 * HOUR;

/** The creator already has a session in this time: accepted, or being accepted right now. */
export async function creatorBusy(db: Db, o: { creatorId: string; startsAt: Date; durationMin: number }, exceptBookingId?: string) {
  const start = o.startsAt.getTime();
  const rows = await db.booking.findMany({
    where: {
      creatorId: o.creatorId,
      startsAt: { gt: new Date(start - LONGEST_MS), lt: new Date(start + o.durationMin * 60_000) },
      OR: [{ status: { in: ['ACCEPTED', 'ON_THE_WAY', 'STARTED'] } }, { status: 'REQUESTED', acceptClaimedAt: { not: null } }],
    },
    select: { id: true, startsAt: true, durationMin: true },
  });
  return rows.some((b) => b.id !== exceptBookingId && b.startsAt.getTime() + b.durationMin * 60_000 > start);
}

type TEvent = 'received' | 'accepted' | 'declined' | 'expired';

/** Tell one side about the offer, unless either of the two blocked the other. Never throws. */
export async function tellChatOffer(o: ChatOffer, event: TEvent, to: 'client' | 'creator', title: string, body: string) {
  try {
    const creator = await prisma.creatorProfile.findUnique({ where: { id: o.creatorId }, select: { userId: true } });
    if (!creator || (await isBlockedEitherWay(o.clientId, creator.userId))) return;
    const chat = o.conversationId ? { conversationId: o.conversationId } : { bookingId: o.bookingId };
    const booked = o.acceptedBookingId ? { acceptedBookingId: o.acceptedBookingId } : {};
    tell(to === 'client' ? o.clientId : creator.userId, `chat_offer.${event}`, { chatOfferId: o.id, ...chat, ...booked }, title, body);
  } catch (err) {
    logger.warn({ err, chatOfferId: o.id }, 'chat offer notification failed');
  }
}
