import { prisma } from '../../lib/prisma';

type Row = { action: string; target: string; meta: unknown; admin: { email: string } | null };
type Account = { displayName: string | null; handle: string; deletedAt: Date | null };

// Actions saved without an admin where meta.userId is the person who did it.
const BY_META_USER = ['MEETUP_CHANGED_BY_HOST', 'MEETUP_SENT_AGAIN', 'CREATOR_LEFT', 'CREATOR_ACCOUNT_DELETED'];
// Saved without an admin or a userId: the creator of the studio request did it.
const BY_STUDIO_CREATOR = 'STUDIO_BOOKING_CANCELLED';

/** Display name, else @handle. A deleted account has no name. */
const accountName = (u: Account, shown = u.displayName): string | null => (u.deletedAt ? null : shown?.trim() || `@${u.handle}`);

const split = (target: string) => {
  const at = target.indexOf(':');
  return { kind: target.slice(0, at < 0 ? 0 : at), id: target.slice(at + 1) };
};

const metaUser = (r: Row): string | undefined => {
  const id = BY_META_USER.includes(r.action) ? (r.meta as { userId?: unknown } | null)?.userId : undefined;
  return typeof id === 'string' ? id : undefined;
};

/** One query for a kind, none when the page has nothing of it. */
async function names<T extends { id: string }>(ids: string[], find: (ids: string[]) => Promise<T[]>, name: (row: T) => string | null) {
  const found = ids.length ? await find([...new Set(ids)]) : [];
  return new Map(found.map((row) => [row.id, name(row)]));
}

const CREATOR = { displayName: true, user: { select: { handle: true, deletedAt: true } } } as const;
const creatorName = (c: { displayName: string; user: { handle: string; deletedAt: Date | null } }) =>
  accountName({ ...c.user, displayName: c.displayName });

/**
 * Who did each audit row and what it was done to, in words. Names and titles only: emails are read to find an
 * admin's account and are never part of a name.
 */
export async function auditNames(rows: Row[]) {
  const targets = rows.map((r) => split(r.target));
  const of = (kind: string) => targets.filter((t) => t.kind === kind).map((t) => t.id);
  const userIds = [...new Set([...of('user'), ...rows.flatMap((r) => metaUser(r) ?? [])])];
  const emails = [...new Set(rows.flatMap((r) => r.admin?.email ?? []))];
  const studioIds = rows.filter((r) => r.action === BY_STUDIO_CREATOR).map((r) => split(r.target).id);

  const [users, creator, meetup, workshop, offer, contract, booking, studio] = await Promise.all([
    userIds.length || emails.length
      ? prisma.user.findMany({
          where: { OR: [{ id: { in: userIds } }, { email: { in: emails } }] },
          select: { id: true, email: true, displayName: true, handle: true, deletedAt: true },
        })
      : [],
    names(of('creator'), (ids) => prisma.creatorProfile.findMany({ where: { id: { in: ids } }, select: { id: true, ...CREATOR } }), (c) => creatorName(c)),
    names(of('meetup'), (ids) => prisma.meetup.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } }), (m) => m.title),
    names(of('workshop'), (ids) => prisma.workshop.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } }), (w) => w.title),
    names(of('offer'), (ids) => prisma.offer.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } }), (o) => o.title),
    names(of('contract'), (ids) => prisma.studioContract.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } }), (c) => c.title),
    names(of('booking'), (ids) => prisma.booking.findMany({ where: { id: { in: ids } }, select: { id: true, offerTitle: true } }), (b) => b.offerTitle),
    names(
      studioIds,
      (ids) => prisma.studioBookingRequest.findMany({ where: { id: { in: ids } }, select: { id: true, creator: { select: CREATOR } } }),
      (s) => creatorName(s.creator),
    ),
  ]);

  const byId = new Map(users.map((u) => [u.id, accountName(u)]));
  const byEmail = new Map(users.map((u) => [u.email, accountName(u)]));
  const byKind: Record<string, Map<string, string | null>> = { user: byId, creator, meetup, workshop, offer, contract, booking };

  return rows.map((r) => {
    const { kind, id } = split(r.target);
    const actor = r.admin
      ? byEmail.get(r.admin.email)
      : r.action === BY_STUDIO_CREATOR ? studio.get(id) : byId.get(metaUser(r) ?? '');
    return { actorName: actor ?? null, targetName: byKind[kind]?.get(id) ?? null };
  });
}
