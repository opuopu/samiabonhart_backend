import type { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { emitToRoom, threadRoom } from '../../realtime/io';
import type { TBookingStatus } from './booking.constant';

/** Tells an open booking chat that the booking moved on. Only after the change is saved. */
export const tellThreadStatus = (bookingId: string, status: TBookingStatus) => emitToRoom(threadRoom(bookingId), 'thread:status', { bookingId, status });

/** Every status change of a booking is saved through here: the transaction first, then the event. A rollback sends nothing. */
export async function saveStatus<T>(
  bookingId: string, to: TBookingStatus, run: (tx: Prisma.TransactionClient) => Promise<T>, opts?: { timeout?: number },
): Promise<T> {
  const out = await prisma.$transaction(run, opts);
  tellThreadStatus(bookingId, to);
  return out;
}
