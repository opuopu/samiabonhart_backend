import { prisma } from '../../lib/prisma';

// Signs that someone takes bookings or payments outside Makora (ADR-0023). We never listen to calls, so these are
// hints for a person to look at. Nothing here acts on an account.

export const OFF_APP_DAYS = 90;
/** One report is enough to be listed. The others must repeat first: one cancelled call or one blocked message is normal. */
export const OFF_APP_MIN = { reporters: 1, cancelledAfterCall: 2, blockedMessages: 3 } as const;

export type TOffAppCounts = { reporters: number; cancelledAfterCall: number; blockedMessages: number };

/** null = not listed. HIGH = two people reported it, or two different signs. */
export function offAppLevel(c: TOffAppCounts): 'HIGH' | 'LOOK' | null {
  const signs = (Object.keys(OFF_APP_MIN) as (keyof TOffAppCounts)[]).filter((k) => c[k] >= OFF_APP_MIN[k]).length;
  if (signs === 0) return null;
  return signs >= 2 || c.reporters >= 2 ? 'HIGH' : 'LOOK';
}

type TEntry = { reporters: Set<string>; cancelled: number; blocked: number; lastAt: Date; bookingId: string | null };

/** People with signs in the last OFF_APP_DAYS days, strongest first. */
export async function listOffAppSigns(p: { skip: number; limit: number }, now = new Date()) {
  const since = new Date(now.getTime() - OFF_APP_DAYS * 86_400_000);
  const [reports, violations, cancelled] = await Promise.all([
    prisma.report.findMany({
      where: { reason: 'ASKED_OFF_APP', status: { in: ['OPEN', 'REVIEWING', 'ACTIONED'] }, createdAt: { gte: since } },
      select: { targetUserId: true, reporterId: true, bookingId: true, createdAt: true },
    }),
    prisma.violation.findMany({ where: { createdAt: { gte: since } }, select: { userId: true, createdAt: true } }),
    prisma.booking.findMany({
      where: { format: { in: ['VIDEO', 'AUDIO'] }, status: { in: ['CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR'] }, cancelledAt: { gte: since } },
      select: { id: true, clientId: true, cancelledBy: true, cancelTier: true, cancelledAt: true },
    }),
  ]);

  const people = new Map<string, TEntry>();
  const entry = (id: string, at: Date) => {
    const e = people.get(id) ?? { reporters: new Set<string>(), cancelled: 0, blocked: 0, lastAt: at, bookingId: null };
    if (at > e.lastAt) e.lastAt = at;
    people.set(id, e);
    return e;
  };

  for (const r of [...reports].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    if (!r.targetUserId) continue;
    const e = entry(r.targetUserId, r.createdAt);
    e.reporters.add(r.reporterId);
    e.bookingId = r.bookingId ?? e.bookingId;
  }
  for (const v of violations) entry(v.userId, v.createdAt).blocked++;

  // Both were in the call, and then one of them cancelled. A no-show never had a call with both.
  const ended = cancelled.filter((b) => b.cancelledBy && b.cancelTier !== 'NO_SHOW');
  const joins = ended.length
    ? await prisma.bookingEvent.findMany({ where: { bookingId: { in: ended.map((b) => b.id) } }, select: { bookingId: true, actorId: true, meta: true } })
    : [];
  const inCall = new Map<string, Set<string>>();
  for (const j of joins) {
    if (!j.actorId || !(j.meta as { callJoin?: string } | null)?.callJoin) continue;
    inCall.set(j.bookingId, (inCall.get(j.bookingId) ?? new Set<string>()).add(j.actorId));
  }
  for (const b of ended) {
    if ((inCall.get(b.id)?.size ?? 0) < 2) continue;
    const e = entry(b.cancelledBy as string, b.cancelledAt as Date);
    e.cancelled++;
    e.bookingId ??= b.id;
  }

  const listed = [...people].flatMap(([userId, e]) => {
    const counts: TOffAppCounts = { reporters: e.reporters.size, cancelledAfterCall: e.cancelled, blockedMessages: e.blocked };
    const level = offAppLevel(counts);
    return level ? [{ userId, level, ...counts, lastAt: e.lastAt, bookingId: e.bookingId }] : [];
  });
  const users = await prisma.user.findMany({
    where: { id: { in: listed.map((l) => l.userId) }, deletedAt: null },
    select: { id: true, displayName: true, handle: true, suspendedAt: true },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  const rows = listed
    .flatMap((l) => {
      const u = byId.get(l.userId);
      return u ? [{ ...l, user: { id: u.id, displayName: u.displayName, handle: u.handle }, suspended: !!u.suspendedAt }] : [];
    })
    .sort((a, b) => (a.level === b.level ? b.lastAt.getTime() - a.lastAt.getTime() : a.level === 'HIGH' ? -1 : 1));
  return { rows: rows.slice(p.skip, p.skip + p.limit), total: rows.length };
}
