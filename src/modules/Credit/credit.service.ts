import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { pct } from '../Booking/booking.money';
import { writeLedger } from '../Payment/payment.ledger';

type Db = Prisma.TransactionClient;

/** Makora credit balance in cents (sum of the wallet lines). */
export async function creditBalance(db: Db, userId: string): Promise<number> {
  const rows = await db.creditEntry.findMany({ where: { userId }, select: { amountCents: true } });
  return rows.reduce((sum, r) => sum + r.amountCents, 0);
}

export async function getWallet(userId: string) {
  const entries = await prisma.creditEntry.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 100 });
  return { balanceCents: await creditBalance(prisma, userId), entries };
}

const promoReason = (code: string) => `promo:${code}`;

export type TCheckedPromo = { id: string; code: string; usedCount: number; discountCents: number };

/** Validate a promo code for this user and price (null = wallet redeem). Does not use it up. */
export async function checkPromo(
  db: Db, userId: string, rawCode: string, priceCents: number | null, now = new Date(),
): Promise<TCheckedPromo> {
  const code = rawCode.trim().toUpperCase();
  const promo = await db.promoCode.findUnique({ where: { code } });
  if (!promo) throw new AppError(httpStatus.NOT_FOUND, 'Promo code not found');
  if (promo.expiresAt && promo.expiresAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'Promo code has expired');
  if (promo.maxUses != null && promo.usedCount >= promo.maxUses) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Promo code is used up');
  }
  const used = await db.creditEntry.findFirst({ where: { userId, reason: promoReason(code) } });
  if (used) throw new AppError(httpStatus.BAD_REQUEST, 'You already used this promo code');

  let discountCents = 0;
  if (promo.amountCents != null) {
    discountCents = priceCents == null ? promo.amountCents : Math.min(promo.amountCents, priceCents);
  } else if (promo.percent != null) {
    if (priceCents == null) throw new AppError(httpStatus.BAD_REQUEST, 'This code works only when booking');
    discountCents = pct(priceCents, Math.min(Math.max(promo.percent, 0), 100) / 100);
  }
  if (discountCents <= 0) throw new AppError(httpStatus.BAD_REQUEST, 'Promo code has no value');
  return { id: promo.id, code, usedCount: promo.usedCount, discountCents };
}

/** Use up one promo use and add its value to the wallet as Makora credit (Makora pays for it). */
export async function claimPromo(db: Db, userId: string, p: TCheckedPromo) {
  // Optimistic claim: fails if someone else used it in between.
  const claimed = await db.promoCode.updateMany({
    where: { id: p.id, usedCount: p.usedCount },
    data: { usedCount: { increment: 1 } },
  });
  if (claimed.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Promo code busy, try again');
  await db.creditEntry.create({ data: { userId, amountCents: p.discountCents, reason: promoReason(p.code) } });
  await writeLedger(db, [
    { userId, kind: 'CREDIT_ISSUE', amountCents: p.discountCents, idempotencyKey: `promo:${p.id}:${userId}` },
  ]);
  return { code: p.code, discountCents: p.discountCents };
}

/** POST /credits/redeem: fixed-amount codes go straight into the wallet. */
export async function redeemPromo(userId: string, code: string) {
  const res = await prisma.$transaction(async (tx) => claimPromo(tx, userId, await checkPromo(tx, userId, code, null)));
  return { ...res, balanceCents: await creditBalance(prisma, userId) };
}
