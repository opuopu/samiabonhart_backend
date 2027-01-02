import type { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { meetupCancelled, TAKEN_STATUSES } from '../SeatPayment/seatPayment.store';

// What a host sees about the meetups they host. Nobody else gets these states or reasons.

export type THostedState = 'WAITING' | 'APPROVED' | 'NOT_APPROVED' | 'CANCELLED' | 'PAST';
type TStateOf = { id: string; approved: boolean; cancelledAt: Date | null; startsAt: Date };

/** Written when the host changes a meetup that is not approved, so it waits again. */
export const SENT_AGAIN = 'MEETUP_SENT_AGAIN';
const ACTIONS = ['MEETUP_REJECT', 'MEETUP_CANCEL', 'MEETUP_APPROVE', SENT_AGAIN];

const reasonOf = (meta: unknown) => {
  const reason = (meta as { reason?: unknown } | null | undefined)?.reason;
  return typeof reason === 'string' && reason.trim() ? reason.trim() : null;
};

/** The last decision about each meetup, from the audit log. */
async function decisions(ids: string[], db: Prisma.TransactionClient = prisma) {
  const rows = ids.length
    ? await db.auditLog.findMany({
      where: { target: { in: ids.map((id) => `meetup:${id}`) }, action: { in: ACTIONS } },
      orderBy: { at: 'asc' },
      select: { target: true, action: true, meta: true },
    })
    : [];
  return new Map(rows.map((r) => [r.target.slice('meetup:'.length), { action: r.action, reason: reasonOf(r.meta) }]));
}

/** State and, when Makora gave one, the reason for each of these meetups. */
export async function hostedStates(rows: TStateOf[], now = new Date()) {
  const last = await decisions(rows.filter((m) => !m.approved || meetupCancelled(m)).map((m) => m.id));
  return new Map(rows.map((m) => {
    const d = last.get(m.id);
    const rejected = !m.approved && d?.action === 'MEETUP_REJECT';
    const state: THostedState = meetupCancelled(m) ? 'CANCELLED' : m.startsAt <= now ? 'PAST' : m.approved ? 'APPROVED' : rejected ? 'NOT_APPROVED' : 'WAITING';
    const stateReason = (state === 'NOT_APPROVED' || (state === 'CANCELLED' && d?.action === 'MEETUP_CANCEL')) ? d?.reason ?? null : null;
    return [m.id, { state, stateReason }];
  }));
}

/** True while the last decision is that this meetup is not approved. */
export const wasRejected = async (id: string, db?: Prisma.TransactionClient) => (await decisions([id], db)).get(id)?.action === 'MEETUP_REJECT';

/** For staff: the meetups that are not approved now, with the reason. The others without approval still wait. */
export async function rejectedMeetups(): Promise<Map<string, string | null>> {
  const open = await prisma.meetup.findMany({ where: { approved: false, cancelledAt: null }, select: { id: true } });
  const last = await decisions(open.map((m) => m.id));
  return new Map([...last].filter(([, d]) => d.action === 'MEETUP_REJECT').map(([id, d]) => [id, d.reason]));
}

/** Every meetup this person hosts, newest start first. No Plus needed: a host whose Plus ended can still see and cancel. */
export async function hostedMeetups(hostId: string, now = new Date()) {
  const rows = await prisma.meetup.findMany({
    where: { hostId },
    orderBy: { startsAt: 'desc' },
    take: 100,
    select: { id: true, title: true, placeText: true, startsAt: true, capacity: true, priceCents: true, approved: true, cancelledAt: true },
  });
  if (!rows.length) return [];
  const [states, seats] = await Promise.all([
    hostedStates(rows, now),
    prisma.meetupRsvp.findMany({ where: { meetupId: { in: rows.map((m) => m.id) }, paymentStatus: { in: TAKEN_STATUSES } }, select: { meetupId: true, paymentStatus: true } }),
  ]);
  // A seat held for an unfinished payment is not "going", as in the detail.
  const going = (id: string) => seats.filter((s) => s.meetupId === id && s.paymentStatus !== 'PENDING').length;
  return rows.map((m) => ({
    id: m.id, title: m.title, placeText: m.placeText, startsAt: m.startsAt, capacity: m.capacity, priceCents: m.priceCents ?? 0,
    going: going(m.id), ...states.get(m.id)!,
  }));
}
