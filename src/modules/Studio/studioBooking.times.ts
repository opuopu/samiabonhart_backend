import { ACTIVE_STATUSES } from '../Booking/booking.constant';
import { SLOT_MIN, toMin, weeklyWindows, zonedToUtc } from '../Discovery/discovery.slots';
import type { prisma } from '../../lib/prisma';
import type { StudioTx } from './studio.rules';
import { addDays, DAY_MS, dayStart, localDay } from './studio.time';

// Free times of a creator for the booking link (ADR-0026): weekly hours and vacation, minus everything that
// already has the time. Whoever gives a time away holds lockCreator(tx, creatorId, 'times').

const MINUTE = 60_000;
type Range = [start: number, end: number];

/** Requests that hold their time: waiting for an answer, or for the deposit within the time to pay. */
export const OPEN_REQUEST = ['AWAITING_DEPOSIT' as const, 'PENDING' as const];

/** What the creator already has between `from` and `to`. `exceptId` is the request that asks. */
export async function busyTimes(db: StudioTx | typeof prisma, creatorId: string, from: Date, to: Date, now: Date, exceptId?: string): Promise<Range[]> {
  // The end is not stored for bookings and requests; none of them is longer than a day.
  const startsAt = { gt: new Date(from.getTime() - DAY_MS), lt: to };
  const bookings = await db.booking.findMany({
    // An unfinished payment for a chat offer takes no time, until the booking is being made.
    where: { creatorId, status: { in: ACTIVE_STATUSES }, startsAt, OR: [{ chatOfferId: null }, { acceptedAt: { not: null } }, { acceptClaimedAt: { not: null } }] }, select: { startsAt: true, durationMin: true },
  });
  const requests = await db.studioBookingRequest.findMany({
    where: { creatorId, status: { in: OPEN_REQUEST }, expiresAt: { gt: now }, startsAt, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { startsAt: true, durationMin: true },
  });
  const events = await db.studioEvent.findMany({ where: { creatorId, startsAt: { lt: to }, endsAt: { gt: from } }, select: { startsAt: true, endsAt: true } });
  return [
    ...[...bookings, ...requests].map((b): Range => [b.startsAt.getTime(), b.startsAt.getTime() + b.durationMin * MINUTE]),
    ...events.map((e): Range => [e.startsAt.getTime(), e.endsAt.getTime()]),
  ].filter(([s, e]) => s < to.getTime() && e > from.getTime());
}

const wallMinutes = (at: number, timeZone: string) => {
  const p = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(at));
  const get = (type: string) => Number(p.find((x) => x.type === type)?.value);
  return get('hour') * 60 + get('minute');
};

/** The weekly hours of one day as instants. A start inside the hour that a clock change skips moves to the first time after it. */
function hoursOf(availability: unknown, day: string): Range[] {
  const { timezone, windows } = weeklyWindows(availability, day);
  return windows.flatMap((w): Range[] => {
    const [s, e] = [toMin(w.start), toMin(w.end)];
    if (!(e > s)) return [];
    let start = zonedToUtc(day, s, timezone).getTime();
    const skipped = s - wallMinutes(start, timezone);
    if (skipped > 0) start += skipped * MINUTE;
    const end = zonedToUtc(day, e, timezone).getTime();
    return end > start ? [[start, end]] : [];
  });
}

export type TFreeInput = {
  availability: unknown;
  vacationUntil: Date | null;
  /** The day asked for, and the zone it is meant in. */
  day: string;
  timeZone: string;
  durationMin: number;
  busy: number[][];
  now: Date;
};

/**
 * Start times on one day that fit the whole service, every 30 minutes from the start of each window.
 * Counted in real minutes, so a day with a clock change gives the hours that really exist.
 */
export function freeStarts(q: TFreeInput): number[] {
  const from = dayStart(q.day, q.timeZone).getTime();
  const to = dayStart(addDays(q.day, 1), q.timeZone).getTime();
  const availability = { timezone: q.timeZone, ...((q.availability ?? {}) as object) };
  const zone = weeklyWindows(availability, q.day).timezone;
  const windows: Range[] = [];
  // The weekly hours may be in another zone, and a long service may run into the next day.
  for (let d = addDays(localDay(new Date(from), zone), -1); d <= addDays(localDay(new Date(to), zone), 1); d = addDays(d, 1)) windows.push(...hoursOf(availability, d));
  windows.sort((a, b) => a[0] - b[0]);

  const open: Range[] = [];
  for (const [s, e] of windows) {
    const last = open[open.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else open.push([s, e]);
  }

  const earliest = Math.max(from, q.now.getTime() + 1, q.vacationUntil?.getTime() ?? 0);
  const length = q.durationMin * MINUTE;
  const out = new Set<number>();
  for (const [s, e] of windows) {
    for (let t = s; t < e && t < to; t += SLOT_MIN * MINUTE) {
      const end = t + length;
      if (t < earliest || !open.some(([a, b]) => a <= t && end <= b)) continue;
      if (!q.busy.some(([a, b]) => t < b && end > a)) out.add(t);
    }
  }
  return [...out].sort((a, b) => a - b);
}
