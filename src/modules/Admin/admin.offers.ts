import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { Page, str } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { withAudit } from './admin.audit';

// Custom offers in the admin panel (ADR-0020). Standard sessions and private chat copies are not managed here.

const STATUS: Record<string, Prisma.OfferWhereInput> = {
  active: { active: true, hiddenAt: null },
  hidden: { hiddenAt: { not: null } },
  off: { active: false, hiddenAt: null },
};
const FORMATS = ['IN_PERSON', 'VIDEO', 'AUDIO'] as const;

const load = async (id: string) => {
  const offer = await prisma.offer.findUnique({ where: { id }, select: { kind: true, title: true, hiddenAt: true, active: true, creatorId: true } });
  if (!offer || offer.kind !== 'CUSTOM') throw new AppError(httpStatus.NOT_FOUND, 'Offer not found');
  return offer;
};

/** The creator hears about it after the change is saved. Never fails the action. */
async function tellCreator(creatorId: string, type: 'hidden' | 'shown' | 'removed', title: string, body: string) {
  const c = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { userId: true } }).catch(() => null);
  if (c) tell(c.userId, `policy.offer_${type}`, {}, title, body);
}

export const AdminOffers = {
  async list(p: Page, q: Record<string, unknown>) {
    const search = (str(q.q) ?? str(q.search))?.trim();
    const format = FORMATS.find((f) => f === q.format);
    const has = { contains: search, mode: 'insensitive' as const };
    const where: Prisma.OfferWhereInput = {
      kind: 'CUSTOM',
      ...(format ? { format } : {}),
      ...(STATUS[str(q.status) ?? ''] ?? {}),
      ...(search ? { OR: [{ title: has }, { description: has }, { creator: { displayName: has } }, { creator: { user: { handle: has } } }] } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.offer.findMany({
        where, skip: p.skip, take: p.limit, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        select: {
          id: true, title: true, description: true, format: true, durationMin: true, priceCents: true, currency: true, active: true,
          hiddenAt: true, hiddenReason: true, creator: { select: { displayName: true, user: { select: { handle: true } } } },
        },
      }),
      prisma.offer.count({ where }),
    ]);
    return {
      rows: rows.map(({ hiddenAt, creator, ...o }) => ({
        ...o, hidden: hiddenAt !== null, creator: { displayName: creator.displayName, handle: creator.user.handle },
      })),
      total,
    };
  },

  async hide(adminId: string, id: string, reason: string) {
    const offer = await load(id);
    const out = await withAudit(adminId, 'OFFER_HIDE', `offer:${id}`, { reason }, async (tx) => {
      const done = await tx.offer.updateMany({ where: { id, hiddenAt: null }, data: { hiddenAt: new Date(), hiddenReason: reason } });
      if (done.count !== 1) throw new AppError(httpStatus.CONFLICT, 'This offer is already hidden');
      return { id, hidden: true, hiddenReason: reason };
    });
    await tellCreator(offer.creatorId, 'hidden', 'Your offer is hidden', `Clients cannot see "${offer.title}" for now. Reason: ${reason}`);
    return out;
  },

  async unhide(adminId: string, id: string) {
    const offer = await load(id);
    const out = await withAudit(adminId, 'OFFER_UNHIDE', `offer:${id}`, undefined, async (tx) => {
      const done = await tx.offer.updateMany({ where: { id, hiddenAt: { not: null } }, data: { hiddenAt: null, hiddenReason: null } });
      if (done.count !== 1) throw new AppError(httpStatus.CONFLICT, 'This offer is not hidden');
      return { id, hidden: false, hiddenReason: null };
    });
    await tellCreator(offer.creatorId, 'shown', 'Your offer is no longer hidden',
      offer.active ? `Clients can see "${offer.title}" again.` : `Makora no longer hides "${offer.title}". It is still switched off.`);
    return out;
  },

  /** Bookings keep pointing at their offer, so a booked one is switched off and hidden instead. */
  async remove(adminId: string, id: string) {
    const offer = await load(id);
    const bookings = await prisma.booking.count({ where: { offerId: id } });
    // Pressed again on an offer that stayed for its bookings: nothing new to tell.
    const before = !offer.active && offer.hiddenAt ? await prisma.auditLog.findFirst({ where: { action: 'OFFER_REMOVE', target: `offer:${id}` } }) : null;
    const out = await withAudit(adminId, 'OFFER_REMOVE', `offer:${id}`, { title: offer.title, bookings }, async (tx) => {
      if (bookings === 0) {
        await tx.offer.delete({ where: { id } });
        return { removed: true, deactivated: false };
      }
      await tx.offer.update({
        where: { id },
        data: { active: false, ...(offer.hiddenAt ? {} : { hiddenAt: new Date(), hiddenReason: 'Removed by an admin' }) },
      });
      return { removed: false, deactivated: true };
    });
    if (!before) await tellCreator(offer.creatorId, 'removed', 'Your offer was removed', `Makora removed "${offer.title}".${bookings ? ' Bookings you already have stay as they are.' : ''}`);
    return out;
  },
};
