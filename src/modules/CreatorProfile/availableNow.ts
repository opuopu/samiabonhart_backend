import type { OnlineOffReason, Prisma } from '../../../generated/prisma/client';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { LIVE_WHERE } from './creatorLive';

// ADR-0019: the "Available now" switch. It turns itself off by time or after ignored requests.
// An accepted Now booking only pauses it: the end time stays, and the switch comes back when that job ends.

/** True only while the switch is on and its time has not run out. A row with no end time is not available. */
export const isAvailableNow = (c: { online: boolean; availableUntil: Date | null }, now = new Date()): boolean =>
  c.online && !!c.availableUntil && c.availableUntil.getTime() > now.getTime();

/** Public copy of a creator row: `online` is the real state, the end time stays private. */
export function publicOnline<T extends { online: boolean; availableUntil: Date | null }>(c: T, now = new Date()): Omit<T, 'availableUntil'> {
  const { availableUntil, ...rest } = c;
  return { ...rest, online: isAvailableNow({ online: c.online, availableUntil }, now) };
}

export const switchOff = (reason: OnlineOffReason) => ({ online: false, availableUntil: null, onlineOffReason: reason, nowIgnoredCount: 0 });

/** Paused for a Now job. `availableUntil` is kept, so the switch can come back. */
export const PAUSED = { online: false, onlineOffReason: 'BOOKED', nowIgnoredCount: 0 } as const;

type Tx = Prisma.TransactionClient;
/** A job nobody checked in to or closed stops counting after this long. */
const NOW_JOB_MAX_MS = 24 * 3_600_000;

/** One change at a time to what a creator takes now. Take it before locking the booking or the creator's row. */
export const lockNowJobs = (tx: Tx, creatorId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`now-job:${creatorId}`}))`;

/** The creator has a Now job that is being accepted, is accepted, or whose session is not over yet. */
export async function hasNowJob(tx: Tx, creatorId: string, now: Date, exceptId?: string): Promise<boolean> {
  const rows = await tx.booking.findMany({
    where: {
      creatorId,
      kind: 'NOW',
      OR: [
        { status: 'REQUESTED', acceptClaimedAt: { not: null } },
        { status: { in: ['ACCEPTED', 'ON_THE_WAY', 'STARTED'] }, acceptedAt: { gt: new Date(now.getTime() - NOW_JOB_MAX_MS) } },
      ],
    },
    select: { id: true, status: true, startsAt: true, startedAt: true, durationMin: true },
  });
  return rows.some((b) => {
    if (b.id === exceptId) return false;
    if (b.status !== 'STARTED') return true;
    const start = Math.max(b.startsAt.getTime(), b.startedAt?.getTime() ?? 0);
    return start + b.durationMin * 60_000 > now.getTime();
  });
}

const OFF_TEXT: Record<OnlineOffReason, string> = {
  EXPIRED: '"Available now" turned off because the time ran out. Turn it on again when you are free.',
  BOOKED: '"Available now" is paused while you do this job. It comes back by itself when the job ends, if your time is not over.',
  IGNORED: '"Available now" turned off because you missed several requests in a row. Turn it on again when you can answer.',
};

/** In-app note for every reason; a push only when the creator did not just act themselves. */
export function tellSwitchedOff(creatorUserId: string, reason: OnlineOffReason): void {
  tell(creatorUserId, 'creator.available_off', { reason }, reason === 'BOOKED' ? '"Available now" is paused' : 'You are no longer available now', OFF_TEXT[reason], { email: false, push: reason !== 'BOOKED' });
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

/** Minute job: the Now job is over and the time is not, so the creator is available again. Only while still live. */
export async function runAvailableNowResume(now = new Date()): Promise<number> {
  // Time ran out during the job: nothing to come back to.
  await prisma.creatorProfile.updateMany({
    where: { online: false, onlineOffReason: 'BOOKED', availableUntil: { lte: now } },
    data: { availableUntil: null },
  });
  const paused = await prisma.creatorProfile.findMany({
    where: { online: false, onlineOffReason: 'BOOKED', availableUntil: { gt: now }, ...LIVE_WHERE },
    select: { id: true, userId: true },
  });
  let done = 0;
  for (const c of paused) {
    try {
      const back = await prisma.$transaction(async (tx) => {
        await lockNowJobs(tx, c.id);
        if (await hasNowJob(tx, c.id, now)) return false;
        const res = await tx.creatorProfile.updateMany({
          where: { id: c.id, online: false, onlineOffReason: 'BOOKED', availableUntil: { gt: now }, ...LIVE_WHERE },
          data: { online: true, onlineOffReason: null, nowIgnoredCount: 0 },
        });
        return res.count === 1;
      });
      if (!back) continue;
      done++;
      tell(c.userId, 'creator.available_on', {}, 'You are available now again', 'Your job is over, so clients can send you Now requests again.', { email: false });
    } catch (err) {
      logger.warn({ err, creatorId: c.id }, 'available-now resume skipped');
    }
  }
  return done;
}
