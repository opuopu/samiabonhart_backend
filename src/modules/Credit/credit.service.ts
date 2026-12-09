import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { prisma } from '../../lib/prisma';
import { pct } from '../Booking/booking.money';
import { writeLedger } from '../Payment/payment.ledger';

type Db = Prisma.TransactionClient;

const DAY_MS = 24 * 60 * 60 * 1000;
const CREDIT_RULE_DEFAULTS = { CREDIT_EXPIRY_DAYS: 365, CREDIT_EXPIRY_REMINDER_DAYS: 30 } as const;
export type TCreditRuleKey = keyof typeof CREDIT_RULE_DEFAULTS;

/** Reason written on the negative line when unspent credit runs out. */
export const CREDIT_EXPIRED_REASON = 'EXPIRED';

/** Read a credit rule; fall back to the default when the row is not seeded yet. */
export async function creditRule(key: TCreditRuleKey): Promise<number> {
  try {
    const n = Number(await getBusinessRule<unknown>(key));
    if (Number.isFinite(n) && n > 0) return n;
  } catch (err) {
    if (!(err instanceof Error && err.message.includes('is not set'))) throw err;
  }
  return CREDIT_RULE_DEFAULTS[key];
}

/** Fields every positive grant carries: it expires CREDIT_EXPIRY_DAYS after issue, nothing spent yet. */
export async function grantFields(amountCents: number, now = new Date()) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error(`Credit grant must be positive integer cents: ${amountCents}`);
  const days = await creditRule('CREDIT_EXPIRY_DAYS');
  return { amountCents, remainingCents: amountCents, expiresAt: new Date(now.getTime() + days * DAY_MS) };
}

/** Add Makora credit to a wallet. The caller writes the ledger line. */
export async function grantCredit(
  db: Db, input: { userId: string; amountCents: number; reason: string; bookingId?: string | null }, now = new Date(),
) {
  return db.creditEntry.create({
    data: { userId: input.userId, reason: input.reason, bookingId: input.bookingId ?? null, ...(await grantFields(input.amountCents, now)) },
  });
}

type TGrant = { id: string; amountCents: number; remainingCents: number | null; expiresAt: Date | null; createdAt: Date };

/** Unspent, unexpired grants, soonest expiry first (rows with no expiry last). */
async function liveGrants(db: Db, userId: string, now: Date) {
  const rows: TGrant[] = await db.creditEntry.findMany({
    where: { userId, amountCents: { gt: 0 } },
    select: { id: true, amountCents: true, remainingCents: true, expiresAt: true, createdAt: true },
  });
  return rows
    .map((g) => ({ ...g, left: g.remainingCents ?? g.amountCents }))
    .filter((g) => g.left > 0 && (g.expiresAt == null || g.expiresAt.getTime() > now.getTime()))
    .sort((a, b) => {
      const ea = a.expiresAt?.getTime() ?? Infinity;
      const eb = b.expiresAt?.getTime() ?? Infinity;
      return ea !== eb ? ea - eb : a.createdAt.getTime() - b.createdAt.getTime();
    });
}

/** Makora credit balance in cents: what is left on grants that have not expired. */
export async function creditBalance(db: Db, userId: string, now = new Date()): Promise<number> {
  return (await liveGrants(db, userId, now)).reduce((sum, g) => sum + g.left, 0);
}

/**
 * Spend credit inside the caller's transaction: soonest-expiring grants first.
 * Each grant is decremented with a compare-and-set UPDATE (row lock); if another
 * transaction touched it first, nothing is written and the whole spend fails with 409.
 */
export async function spendCredit(
  db: Db, userId: string, cents: number, meta: { reason: string; bookingId?: string | null }, now = new Date(),
) {
  if (!Number.isInteger(cents) || cents <= 0) throw new Error(`Credit spend must be positive integer cents: ${cents}`);
  const grants = await liveGrants(db, userId, now);
  if (grants.reduce((s, g) => s + g.left, 0) < cents) {
    throw new AppError(httpStatus.CONFLICT, 'Your credit changed, try again');
  }
  let due = cents;
  for (const g of grants) {
    if (due === 0) break;
    const take = Math.min(g.left, due);
    const hit = await db.creditEntry.updateMany({
      where: { id: g.id, remainingCents: g.remainingCents },
      data: { remainingCents: g.left - take },
    });
    if (hit.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Your credit changed, try again');
    due -= take;
  }
  await db.creditEntry.create({ data: { userId, amountCents: -cents, reason: meta.reason, bookingId: meta.bookingId ?? null } });
}

/** Balance plus the next amount to expire (shown next to the balance). */
export async function creditSummary(db: Db, userId: string, now = new Date()) {
  const grants = await liveGrants(db, userId, now);
  const balanceCents = grants.reduce((s, g) => s + g.left, 0);
  const first = grants.find((g) => g.expiresAt);
  const nextExpiry = first?.expiresAt
    ? {
        amountCents: grants.filter((g) => g.expiresAt?.getTime() === first.expiresAt!.getTime()).reduce((s, g) => s + g.left, 0),
        expiresAt: first.expiresAt,
      }
    : null;
  return { balanceCents, nextExpiry };
}

export async function getWallet(userId: string, now = new Date()) {
  const entries = await prisma.creditEntry.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 100 });
  return { ...(await creditSummary(prisma, userId, now)), entries };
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
  await grantCredit(db, { userId, amountCents: p.discountCents, reason: promoReason(p.code) });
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
