import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import { codedError } from '../../errors/AppError';
import { momentText } from '../../lib/dateText';
import { rule } from './booking.rules';

// When the creator may say "I'm on my way" and check in. Both lock or announce something for the client,
// so they open shortly before the start. A Now booking is always close to its start and has no such limit.

type TArrivalRow = { kind: string; status: string; startsAt: Date };

const before = (b: TArrivalRow, minutes: number) => new Date(b.startsAt.getTime() - minutes * 60_000);

/** For the creator's screens. Null when it does not apply (any more). */
export async function arrivalInfo(b: TArrivalRow) {
  const waiting = b.kind !== 'NOW' && (b.status === 'ACCEPTED' || b.status === 'ON_THE_WAY');
  if (!waiting) return { onTheWayOpensAt: null, checkInOpensAt: null };
  const [way, check] = await Promise.all([rule('ON_THE_WAY_OPEN_BEFORE_MIN'), rule('CHECKIN_OPEN_BEFORE_MIN')]);
  return { onTheWayOpensAt: b.status === 'ACCEPTED' ? before(b, way) : null, checkInOpensAt: before(b, check) };
}

async function assertOpen(b: TArrivalRow, now: Date, opensAt: Date | null, code: string, what: string) {
  if (!opensAt || now.getTime() >= opensAt.getTime()) return;
  throw codedError(httpStatus.CONFLICT, `${what} opens ${momentText(opensAt)}`, code, { opensAt: opensAt.toISOString() });
}

export const assertOnTheWayOpen = async (b: TArrivalRow, now: Date) =>
  assertOpen(b, now, (await arrivalInfo(b)).onTheWayOpensAt, 'ON_THE_WAY_TOO_EARLY', '"I\'m on my way"');

export const assertCheckInOpen = async (b: TArrivalRow, now: Date) =>
  assertOpen(b, now, (await arrivalInfo(b)).checkInOpensAt, 'CHECK_IN_TOO_EARLY', 'Check-in');

/** The status change only counts for the start time that was checked: a new time may be accepted at the same moment. */
export const sameStart = (b: TArrivalRow): Prisma.BookingWhereInput => ({ startsAt: b.startsAt });
