import type { Prisma } from '../../../generated/prisma/client';
import type { TReferralTerms } from './referral.constant';

type Db = Prisma.TransactionClient;

/** Open or ever accepted. A request that closed without an accept does not count (ADR-0021). */
export const COUNTED_BOOKING = {
  OR: [{ acceptedAt: { not: null } }, { status: 'REQUESTED' }],
} satisfies Prisma.BookingWhereInput;

/** Codes work only for an approved creator whose account is open. Returns null otherwise. */
export async function openCreator(db: Db, creatorId: string) {
  const creator = await db.creatorProfile.findUnique({ where: { id: creatorId }, select: { id: true, userId: true, displayName: true, status: true } });
  if (creator?.status !== 'APPROVED') return null;
  const user = await db.user.findUnique({ where: { id: creator.userId }, select: { handle: true, suspendedAt: true, deletedAt: true } });
  if (!user || user.suspendedAt || user.deletedAt) return null;
  return { id: creator.id, userId: creator.userId, displayName: creator.displayName, handle: user.handle };
}

export type TReferralQuote = { discountCents: number; reason: null | 'BELOW_MINIMUM' | 'NOT_ELIGIBLE' };

/**
 * Referral discount for this client, creator and price, without a promo code. Only the first booking with the
 * creator gets it; a booking made with a promo code leaves it unused. For the real booking, call it in the
 * transaction that inserts the booking, after the client's row is locked.
 */
export async function referralQuote(
  db: Db, q: { clientId: string; creatorId: string; priceCents: number }, terms: TReferralTerms,
): Promise<TReferralQuote> {
  const no: TReferralQuote = { discountCents: 0, reason: 'NOT_ELIGIBLE' };
  const client = await db.user.findUnique({ where: { id: q.clientId }, select: { referredByCreatorId: true } });
  if (!client?.referredByCreatorId || client.referredByCreatorId !== q.creatorId || terms.discountCents === 0) return no;
  const code = await db.creatorReferralCode.findUnique({ where: { creatorId: q.creatorId }, select: { active: true } });
  if (!code?.active || !(await openCreator(db, q.creatorId))) return no;
  const earlier = await db.booking.findFirst({
    where: { clientId: q.clientId, creatorId: q.creatorId, promoCodeId: null, ...COUNTED_BOOKING },
    select: { id: true },
  });
  if (earlier) return no;
  if (q.priceCents < terms.minBookingCents) return { discountCents: 0, reason: 'BELOW_MINIMUM' };
  return { discountCents: Math.min(terms.discountCents, q.priceCents), reason: null };
}
