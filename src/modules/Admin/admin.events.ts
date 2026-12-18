import { prisma } from '../../lib/prisma';
import { seatKey } from '../SeatPayment/seatPayment.service';
import type { TSeatKind } from '../SeatPayment/seatPayment.store';

// Facts the admin lists show for meetups and workshops. Read only: counts, never who holds a seat.

export const eventStatus = (e: { startsAt: Date; cancelledAt: Date | null }, now = new Date()) =>
  e.cancelledAt ? ('CANCELLED' as const) : e.startsAt <= now ? ('PAST' as const) : ('UPCOMING' as const);

/** Filter for ?status=upcoming|past|cancelled. Anything else means all. */
export function workshopStatusWhere(status: string | undefined, now = new Date()) {
  if (status === 'upcoming') return { cancelledAt: null, startsAt: { gt: now } };
  if (status === 'past') return { cancelledAt: null, startsAt: { lte: now } };
  if (status === 'cancelled') return { cancelledAt: { not: null } };
  return {};
}

export type TSeatCounts = {
  /** Places used: free, paid and unpaid holds. */
  takenCount: number;
  /** Free and paid seats, as the app counts "going". */
  goingCount: number;
  paidCount: number;
  /** Unpaid holds. A cancel releases them. */
  pendingCount: number;
  /** People a cancel refunds: paid seats, and late cancellers whose money was kept. Above 0 on a cancelled event = refunds still to do. */
  refundCount: number;
};

/** Seat counts for one page of events, in two queries. Same rules as refundEvent. */
export async function seatCounts(kind: TSeatKind, ids: string[]): Promise<(id: string) => TSeatCounts> {
  const select = { amountCents: true, paymentIntentId: true, paymentStatus: true } as const;
  const seats = !ids.length
    ? []
    : kind === 'meetup'
      ? (await prisma.meetupRsvp.findMany({ where: { meetupId: { in: ids } }, select: { ...select, meetupId: true } })).map((r) => ({ ...r, eventId: r.meetupId }))
      : (await prisma.workshopEnrolment.findMany({ where: { workshopId: { in: ids } }, select: { ...select, workshopId: true } })).map((r) => ({ ...r, eventId: r.workshopId }));

  // Money still held for given-up seats: charged minus refunded.
  const keys = seats.flatMap((s) => (s.paymentStatus === 'REFUNDED' && s.paymentIntentId ? [seatKey(kind, s.eventId, s.paymentIntentId)] : []));
  const lines = keys.length
    ? await prisma.ledgerEntry.findMany({
        where: { idempotencyKey: { in: keys.flatMap((k) => [`${k}:charge`, `${k}:refund_member`, `${k}:refund_cancel`]) } },
        select: { kind: true, amountCents: true, idempotencyKey: true },
      })
    : [];
  const kept = new Map<string, number>();
  for (const l of lines) {
    const key = (l.idempotencyKey ?? '').replace(/:[^:]+$/, '');
    kept.set(key, (kept.get(key) ?? 0) + (l.kind === 'CHARGE' ? l.amountCents : -l.amountCents));
  }

  const out = new Map<string, TSeatCounts>();
  const of = (id: string) => out.get(id) ?? { takenCount: 0, goingCount: 0, paidCount: 0, pendingCount: 0, refundCount: 0 };
  for (const s of seats) {
    const c = of(s.eventId);
    out.set(s.eventId, c);
    if (s.paymentStatus !== 'REFUNDED') c.takenCount++;
    if (s.paymentStatus === 'FREE' || s.paymentStatus === 'PAID') c.goingCount++;
    if (s.paymentStatus === 'PENDING') c.pendingCount++;
    if (s.paymentStatus === 'PAID') {
      c.paidCount++;
      c.refundCount++;
    } else if (s.paymentStatus === 'REFUNDED' && s.paymentIntentId && (kept.get(seatKey(kind, s.eventId, s.paymentIntentId)) ?? 0) > 0) {
      c.refundCount++;
    }
  }
  return of;
}
