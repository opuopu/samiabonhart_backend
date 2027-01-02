import type { Prisma, SeatPaymentStatus } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';

type Tx = Prisma.TransactionClient;

export type TSeatKind = 'meetup' | 'workshop';

/** One paid or free seat (meetup RSVP or workshop enrolment) with the event facts money logic needs. */
export type TSeat = {
  kind: TSeatKind;
  eventId: string;
  userId: string;
  hostId: string;
  amountCents: number;
  paymentIntentId: string | null;
  paymentStatus: SeatPaymentStatus;
  startsAt: Date;
  cancelled: boolean;
  createdAt: Date;
  /** The host changed the time or place after this seat was taken: all the money back until the start. */
  fullRefund?: boolean;
};

/** Seats that hold or will hold a place. REFUNDED seats are given up. */
export const TAKEN_STATUSES: SeatPaymentStatus[] = ['FREE', 'PENDING', 'PAID'];

/** A cancelled meetup or workshop keeps its row with `cancelledAt` set (ADR-0011). */
export const meetupCancelled = (m: { cancelledAt: Date | null }) => m.cancelledAt != null;
export const workshopCancelled = (w: { cancelledAt: Date | null }) => w.cancelledAt != null;

type TEventInfo = { hostId: string; startsAt: Date; cancelled: boolean };
type TSeatRow = { userId: string; amountCents: number; paymentIntentId: string | null; paymentStatus: SeatPaymentStatus; createdAt: Date };

const toSeat = (kind: TSeatKind, eventId: string, ev: TEventInfo, r: TSeatRow): TSeat => ({
  kind,
  eventId,
  userId: r.userId,
  hostId: ev.hostId,
  amountCents: r.amountCents,
  paymentIntentId: r.paymentIntentId,
  paymentStatus: r.paymentStatus,
  startsAt: ev.startsAt,
  cancelled: ev.cancelled,
  createdAt: r.createdAt,
});

async function eventInfo(kind: TSeatKind, eventId: string): Promise<TEventInfo | null> {
  if (kind === 'meetup') {
    const m = await prisma.meetup.findUnique({ where: { id: eventId }, select: { hostId: true, startsAt: true, cancelledAt: true } });
    return m ? { hostId: m.hostId, startsAt: m.startsAt, cancelled: meetupCancelled(m) } : null;
  }
  const w = await prisma.workshop.findUnique({ where: { id: eventId }, select: { hostId: true, startsAt: true, cancelledAt: true } });
  return w ? { hostId: w.hostId, startsAt: w.startsAt, cancelled: workshopCancelled(w) } : null;
}

export async function findSeatByIntent(paymentIntentId: string): Promise<TSeat | null> {
  const r = await prisma.meetupRsvp.findUnique({ where: { paymentIntentId } });
  if (r) {
    const ev = await eventInfo('meetup', r.meetupId);
    return ev ? toSeat('meetup', r.meetupId, ev, r) : null;
  }
  const e = await prisma.workshopEnrolment.findUnique({ where: { paymentIntentId } });
  if (e) {
    const ev = await eventInfo('workshop', e.workshopId);
    return ev ? toSeat('workshop', e.workshopId, ev, e) : null;
  }
  return null;
}

/** One person's seat. */
export async function findSeat(kind: TSeatKind, eventId: string, userId: string): Promise<TSeat | null> {
  const r: TSeatRow | null =
    kind === 'meetup'
      ? await prisma.meetupRsvp.findFirst({ where: { meetupId: eventId, userId } })
      : await prisma.workshopEnrolment.findFirst({ where: { workshopId: eventId, userId } });
  const ev = r && (await eventInfo(kind, eventId));
  return r && ev ? toSeat(kind, eventId, ev, r) : null;
}

export async function eventSeats(kind: TSeatKind, eventId: string): Promise<TSeat[]> {
  const ev = await eventInfo(kind, eventId);
  if (!ev) return [];
  const rows: TSeatRow[] =
    kind === 'meetup'
      ? await prisma.meetupRsvp.findMany({ where: { meetupId: eventId } })
      : await prisma.workshopEnrolment.findMany({ where: { workshopId: eventId } });
  return rows.map((r) => toSeat(kind, eventId, ev, r));
}

/** Move a seat from one payment status to another. Returns 0 when it was not in `from` (someone else moved it). */
export async function setSeatStatus(tx: Tx, kind: TSeatKind, paymentIntentId: string, from: SeatPaymentStatus, to: SeatPaymentStatus) {
  const where = { paymentIntentId, paymentStatus: from };
  const res =
    kind === 'meetup'
      ? await tx.meetupRsvp.updateMany({ where, data: { paymentStatus: to } })
      : await tx.workshopEnrolment.updateMany({ where, data: { paymentStatus: to } });
  return res.count;
}

/** Drop an unpaid seat so the place opens again. */
export async function removePendingSeat(tx: Tx, kind: TSeatKind, paymentIntentId: string) {
  const where = { paymentIntentId, paymentStatus: 'PENDING' as const };
  const res = kind === 'meetup' ? await tx.meetupRsvp.deleteMany({ where }) : await tx.workshopEnrolment.deleteMany({ where });
  return res.count;
}

/** Unpaid seats created before `cutoff` (and not before `from`), both kinds, oldest first. */
export async function pendingSeatsBefore(cutoff: Date, take = 100, from?: Date): Promise<TSeat[]> {
  const where = { paymentStatus: 'PENDING' as const, createdAt: { lte: cutoff, ...(from ? { gte: from } : {}) } };
  const orderBy = { createdAt: 'asc' as const };
  const [rsvps, enrolments] = await Promise.all([
    prisma.meetupRsvp.findMany({ where, orderBy, take }),
    prisma.workshopEnrolment.findMany({ where, orderBy, take }),
  ]);
  const out: TSeat[] = [];
  for (const r of rsvps) {
    const ev = await eventInfo('meetup', r.meetupId);
    if (ev) out.push(toSeat('meetup', r.meetupId, ev, r));
  }
  for (const e of enrolments) {
    const ev = await eventInfo('workshop', e.workshopId);
    if (ev) out.push(toSeat('workshop', e.workshopId, ev, e));
  }
  return out;
}

/** Card-paid seats of events that started between `from` and `to` and were not cancelled. */
export async function startedPaidSeats(from: Date, to: Date, take = 200): Promise<TSeat[]> {
  const window = { gte: from, lte: to };
  const [meetups, workshops] = await Promise.all([
    prisma.meetup.findMany({ where: { startsAt: window, priceCents: { gt: 0 }, cancelledAt: null }, select: { id: true }, take }),
    prisma.workshop.findMany({ where: { startsAt: window, priceCents: { gt: 0 }, cancelledAt: null }, select: { id: true }, take }),
  ]);
  const out: TSeat[] = [];
  for (const { id } of meetups) out.push(...(await eventSeats('meetup', id)));
  for (const { id } of workshops) out.push(...(await eventSeats('workshop', id)));
  return out.filter((s) => !s.cancelled && s.paymentIntentId && (s.paymentStatus === 'PAID' || s.paymentStatus === 'REFUNDED'));
}
