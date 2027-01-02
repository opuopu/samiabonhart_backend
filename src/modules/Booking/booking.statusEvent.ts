import type { Prisma } from '../../../generated/prisma/client';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { emitToRoom, threadRoom, userRoom } from '../../realtime/io';
import { SEEN_BY_CREATOR, type TBookingStatus } from './booking.constant';

/** Tells both people on any page that the booking changed. The creator hears nothing of a request they may not see. */
async function tellPeople(bookingId: string) {
  try {
    const b = await prisma.booking.findUnique({ where: { id: bookingId }, select: { clientId: true, creatorId: true } });
    if (!b) return;
    emitToRoom(userRoom(b.clientId), 'booking:updated', { bookingId });
    const [creator, seen] = await Promise.all([
      prisma.creatorProfile.findUnique({ where: { id: b.creatorId }, select: { userId: true } }),
      prisma.booking.count({ where: { id: bookingId, ...SEEN_BY_CREATOR } }),
    ]);
    if (creator && seen > 0) emitToRoom(userRoom(creator.userId), 'booking:updated', { bookingId });
  } catch (err) {
    logger.warn({ err, bookingId }, 'booking update not sent');
  }
}

/** Tells an open booking chat, and both people wherever they are, that the booking moved on. Only after the change is saved. */
export const tellThreadStatus = (bookingId: string, status: TBookingStatus) => {
  emitToRoom(threadRoom(bookingId), 'thread:status', { bookingId, status });
  void tellPeople(bookingId);
};

/** Every status change of a booking is saved through here: the transaction first, then the event. A rollback sends nothing. */
export async function saveStatus<T>(
  bookingId: string, to: TBookingStatus, run: (tx: Prisma.TransactionClient) => Promise<T>, opts?: { timeout?: number },
): Promise<T> {
  const out = await prisma.$transaction(run, opts);
  tellThreadStatus(bookingId, to);
  return out;
}
