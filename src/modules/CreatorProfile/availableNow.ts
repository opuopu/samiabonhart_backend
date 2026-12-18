import type { OnlineOffReason } from '../../../generated/prisma/client';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';

// ADR-0019: the "Available now" switch. It turns itself off by time, by an accepted booking, or after ignored requests.

/** True only while the switch is on and its time has not run out. A row with no end time is not available. */
export const isAvailableNow = (c: { online: boolean; availableUntil: Date | null }, now = new Date()): boolean =>
  c.online && !!c.availableUntil && c.availableUntil.getTime() > now.getTime();

/** Public copy of a creator row: `online` is the real state, the end time stays private. */
export function publicOnline<T extends { online: boolean; availableUntil: Date | null }>(c: T, now = new Date()): Omit<T, 'availableUntil'> {
  const { availableUntil, ...rest } = c;
  return { ...rest, online: isAvailableNow({ online: c.online, availableUntil }, now) };
}

export const switchOff = (reason: OnlineOffReason) => ({ online: false, availableUntil: null, onlineOffReason: reason, nowIgnoredCount: 0 });

const OFF_TEXT: Record<OnlineOffReason, string> = {
  EXPIRED: '"Available now" turned off because the time ran out. Turn it on again when you are free.',
  BOOKED: '"Available now" turned off because you accepted a booking.',
  IGNORED: '"Available now" turned off because you missed several requests in a row. Turn it on again when you can answer.',
};

/** In-app note for every reason; a push only when the creator did not just act themselves. */
export function tellSwitchedOff(creatorUserId: string, reason: OnlineOffReason): void {
  tell(creatorUserId, 'creator.available_off', { reason }, 'You are no longer available now', OFF_TEXT[reason], { email: false, push: reason !== 'BOOKED' });
}

const BATCH = 200;

/** Minute job: turn off every switch whose time is over, and rows switched on before end times existed. */
export async function runAvailableNowOff(now = new Date()): Promise<number> {
  const due = await prisma.creatorProfile.findMany({
    where: { online: true, OR: [{ availableUntil: null }, { availableUntil: { lte: now } }] },
    select: { id: true, userId: true, availableUntil: true },
    take: BATCH,
  });
  let done = 0;
  for (const c of due) {
    try {
      // Same end time as read: a creator who just switched on again is left alone.
      const res = await prisma.creatorProfile.updateMany({
        where: { id: c.id, online: true, availableUntil: c.availableUntil },
        data: { online: false, availableUntil: null, onlineOffReason: 'EXPIRED' },
      });
      if (res.count !== 1) continue;
      done++;
      tellSwitchedOff(c.userId, 'EXPIRED');
    } catch (err) {
      logger.warn({ err, creatorId: c.id }, 'available-now switch off skipped');
    }
  }
  return done;
}
