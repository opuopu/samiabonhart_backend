import { prisma } from '../../lib/prisma';
import { meetupCancelled } from '../SeatPayment/seatPayment.store';

/**
 * The meetups this person has a seat in, also past and cancelled ones. A seat they gave up is not in the list; one that
 * was refunded because the meetup was cancelled is. No Plus needed: someone whose Plus ended still has their seat.
 */
export async function joinedMeetups(userId: string) {
  const seats = await prisma.meetupRsvp.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 100,
    select: { meetupId: true, paymentStatus: true, amountCents: true },
  });
  if (!seats.length) return [];
  const ids = seats.map((s) => s.meetupId);
  const [meetups, going] = await Promise.all([
    prisma.meetup.findMany({
      where: { id: { in: ids }, approved: true },
      select: { id: true, title: true, placeText: true, startsAt: true, capacity: true, cancelledAt: true },
    }),
    prisma.meetupRsvp.findMany({ where: { meetupId: { in: ids }, paymentStatus: { in: ['FREE', 'PAID'] } }, select: { meetupId: true } }),
  ]);
  const byId = new Map(meetups.map((m) => [m.id, m]));
  return seats.flatMap((s) => {
    const m = byId.get(s.meetupId);
    if (!m || (s.paymentStatus === 'REFUNDED' && !meetupCancelled(m))) return [];
    return [{
      id: m.id, title: m.title, placeText: m.placeText, startsAt: m.startsAt, capacity: m.capacity,
      going: going.filter((g) => g.meetupId === m.id).length,
      cancelled: meetupCancelled(m), paymentStatus: s.paymentStatus, amountCents: s.amountCents,
    }];
  });
}
