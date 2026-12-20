import { logger } from '../lib/logger';
import { notify } from '../lib/notify';
import { prisma } from '../lib/prisma';
import { onceForEvent } from '../lib/webhookEvent';
import { callJoiners } from '../modules/Booking/booking.call';
import { rule } from '../modules/Booking/booking.rules';

const BATCH = 100;
const MINUTE = 60_000;

/**
 * Tells both sides when the call opens, CALL_OPEN_BEFORE_MIN before the start (ADR-0023). Once per person and
 * start time, so a moved booking is announced again. Someone who already joined is not told.
 */
export async function runCallReminders(now = new Date()): Promise<number> {
  const before = await rule('CALL_OPEN_BEFORE_MIN');
  const due = await prisma.booking.findMany({
    where: {
      format: { in: ['VIDEO', 'AUDIO'] },
      status: { in: ['ACCEPTED', 'ON_THE_WAY'] },
      startsAt: { gt: now, lte: new Date(now.getTime() + before * MINUTE) },
    },
    select: { id: true, clientId: true, creatorId: true, startsAt: true, format: true },
    take: BATCH,
  });
  let done = 0;
  for (const b of due) {
    try {
      const creator = await prisma.creatorProfile.findUnique({ where: { id: b.creatorId }, select: { userId: true } });
      const joined = await callJoiners(b);
      const min = Math.max(1, Math.ceil((b.startsAt.getTime() - now.getTime()) / MINUTE));
      for (const userId of [b.clientId, creator?.userId]) {
        if (!userId || joined.has(userId)) continue;
        const out = await onceForEvent('job', `call_opens:${b.id}:${b.startsAt.getTime()}:${userId}`, () =>
          notify(userId, 'booking.call_opens', { bookingId: b.id }, {
            title: b.format === 'AUDIO' ? 'Your audio call is open' : 'Your video call is open',
            body: `It starts in ${min} ${min === 1 ? 'minute' : 'minutes'}. Join from your booking.`,
            urgent: true,
            email: false,
            expiresAt: b.startsAt,
          }),
        );
        if (!out.duplicate) done++;
      }
    } catch (err) {
      logger.warn({ err, bookingId: b.id }, 'call reminder skipped');
    }
  }
  return done;
}
