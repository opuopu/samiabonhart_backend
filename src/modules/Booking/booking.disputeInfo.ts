import type { Prisma } from '../../../generated/prisma/client';
import { moneyExact } from '../../lib/moneyText';
import { prisma } from '../../lib/prisma';
import type { TSettlement } from './booking.money';

// What people are told and shown about a reported booking: who reported what, and how a split ended.

type TEvent = { to: string; actorId: string | null; at: Date; meta?: Prisma.JsonValue };

/** The latest report on the booking: what was written and when. Null when nobody reported a problem. */
export function reportOf<T extends TEvent>(events: T[]) {
  const e = events.filter((x) => x.to === 'DISPUTED').pop();
  if (!e) return null;
  const reason = (e.meta as { reason?: unknown } | null | undefined)?.reason;
  return { reason: typeof reason === 'string' && reason.trim() ? reason : null, openedAt: e.at, actorId: e.actorId };
}

/** Names behind event actors. A decision by staff holds the id of the admin login, which has no name of its own. */
async function actorNames(ids: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!ids.length) return names;
  for (const u of await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true, handle: true } })) {
    const name = u.displayName?.trim() || u.handle;
    if (name) names.set(u.id, name);
  }
  const rest = ids.filter((id) => !names.has(id));
  if (!rest.length) return names;
  const staff = await prisma.adminUser.findMany({ where: { id: { in: rest } }, select: { id: true, email: true } });
  if (!staff.length) return names;
  const logins = await prisma.user.findMany({ where: { email: { in: staff.map((s) => s.email) } }, select: { email: true, displayName: true } });
  for (const s of staff) names.set(s.id, logins.find((u) => u.email === s.email)?.displayName?.trim() || s.email);
  return names;
}

/** For the admin: the report, and the name on each event. `actorName` is null when Makora's system did it. */
export async function eventsWithNames<T extends TEvent>(events: T[]) {
  const names = await actorNames([...new Set(events.flatMap((e) => (e.actorId ? [e.actorId] : [])))]);
  const nameOf = (id: string | null) => (id ? names.get(id) ?? null : null);
  const report = reportOf(events);
  return {
    events: events.map((e) => ({ ...e, actorName: nameOf(e.actorId) })),
    dispute: report && { reason: report.reason, openedAt: report.openedAt, openedByName: nameOf(report.actorId) },
  };
}

const isSplit = (s: TSettlement) => s.toCreatorCents + s.platformFeeCents > 0;
const toClient = (s: TSettlement) => s.toCardCents + s.toCreditCents;

/** What the client got back when a report ended in a split. Null for a full refund and for every other booking. */
export async function partialRefundCentsOf(b: { id: string; status: string }): Promise<number | null> {
  if (b.status !== 'REFUNDED') return null;
  const e = await prisma.bookingEvent.findFirst({ where: { bookingId: b.id, from: 'DISPUTED', to: 'REFUNDED' } });
  const s = (e?.meta as { settlement?: TSettlement } | null | undefined)?.settlement;
  return s && isSplit(s) ? toClient(s) : null;
}

/**
 * Notices for a split, null when the whole booking was refunded. `paidCents` is what the client paid themselves,
 * so a referral discount is never counted as their money. The creator only hears their own amount.
 */
export function splitNotices(s: TSettlement, paidCents: number): { client: string; creator: string } | null {
  if (!isSplit(s)) return null;
  const back = toClient(s);
  return {
    client: back > 0 ? `We refunded ${moneyExact(back)} of ${moneyExact(paidCents)}.` : 'We looked at your report. There is no refund for this booking.',
    creator: `You get ${moneyExact(s.toCreatorCents)} after the fee.`,
  };
}
