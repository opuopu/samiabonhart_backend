import httpStatus from 'http-status';
import type { LedgerKind } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { dayText } from '../../lib/dateText';
import { sendEmail } from '../../lib/email';
import { logger } from '../../lib/logger';
import type { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { LEDGER_STATUS } from '../Booking/booking.constant';
import { splitOldPromos } from './payment.promo';
import { isTipKey } from './payment.tips';

// PAY-08: receipts are read from the ledger, never from booking fields, so they always match
// the money that really moved. One receipt per booking, seen from the client or the creator side.

export const CLIENT_KINDS: LedgerKind[] = ['HOLD', 'CHARGE', 'CREDIT_SPEND', 'REFERRAL_DISCOUNT', 'PROMO_DISCOUNT', 'TIP', 'REFUND', 'CREDIT_ISSUE'];
export const CREATOR_KINDS: LedgerKind[] = ['TRANSFER', 'PLATFORM_FEE'];

export type TRole = 'client' | 'creator';

export type TLedgerRow = {
  id: string;
  kind: LedgerKind;
  amountCents: number;
  currency: string;
  status: string;
  idempotencyKey: string | null;
  userId: string | null;
  scheduledFor: Date | null;
  createdAt: Date;
};

export type TReceiptBooking = {
  id: string;
  clientId: string;
  creatorId: string;
  status: string;
  startsAt: Date;
  createdAt: Date;
  currency: string;
  priceCents: number;
  title: string | null;
  counterpart: string | null;
};

export type TClientTotals = {
  cardCents: number;
  creditCents: number;
  /** Paid by Makora, not part of totalCents. */
  referralDiscountCents: number;
  /** Promo code, paid by Makora, not part of totalCents. */
  promoDiscountCents: number;
  heldCents: number;
  /** The card hold of a request that closed without a charge. */
  releasedHoldCents: number;
  tipCents: number;
  refundedCents: number;
  creditBackCents: number;
  totalCents: number;
};

export type TCreatorTotals = {
  sessionCents: number;
  feeCents: number;
  tipCents: number;
  payoutCents: number;
  paidOutCents: number;
  scheduledCents: number;
};

export type TReceiptLine = { id: string; kind: LedgerKind; amountCents: number; status: string; isTip: boolean; scheduledFor: Date | null; at: Date };

export type TReceipt = {
  id: string;
  bookingId: string;
  role: TRole;
  bookingStatus: string;
  title: string | null;
  counterpart: string | null;
  sessionAt: Date;
  /** When the client paid (or the card was held), or when the creator's payout is due. Null while nothing moved. */
  paidAt: Date | null;
  createdAt: Date;
  currency: string;
  priceCents: number;
  totals: TClientTotals | TCreatorTotals;
  lines: TReceiptLine[];
};

const CLOSED_UNPAID = ['DECLINED', 'EXPIRED', 'CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR', 'TAKEN'];

const sum = (rows: TLedgerRow[], pick: (r: TLedgerRow) => boolean) => rows.filter(pick).reduce((n, r) => n + r.amountCents, 0);

/** The full price set aside for the creator after accept (`<booking>:hold`). Our own bookkeeping, not a move on the client's card. */
const isEscrowLine = (r: TLedgerRow) => r.kind === 'HOLD' && !!r.idempotencyKey?.endsWith(':hold');

function paidAtOf(mine: TLedgerRow[], role: TRole): Date | null {
  const first = (k: LedgerKind) => mine.find((r) => r.kind === k && r.amountCents > 0 && !isTipKey(r.idempotencyKey));
  if (role === 'creator') {
    const r = first('TRANSFER');
    return r ? (r.scheduledFor ?? r.createdAt) : null;
  }
  return (first('CHARGE') ?? first('CREDIT_SPEND') ?? first('REFERRAL_DISCOUNT') ?? first('PROMO_DISCOUNT') ?? first('HOLD'))?.createdAt ?? null;
}

/** Pure: build one receipt from a booking and its ledger lines. */
export function buildReceipt(b: TReceiptBooking, ledger: TLedgerRow[], role: TRole, creatorUserId?: string): TReceipt {
  const mine =
    role === 'client'
      ? ledger.filter((r) => CLIENT_KINDS.includes(r.kind))
      : ledger.filter((r) => r.kind === 'PLATFORM_FEE' || (r.kind === 'TRANSFER' && (!creatorUserId || r.userId === creatorUserId)));
  const of = (k: LedgerKind) => sum(mine, (r) => r.kind === k);

  let totals: TClientTotals | TCreatorTotals;
  if (role === 'client') {
    const cardCents = of('CHARGE');
    const creditCents = of('CREDIT_SPEND');
    const referralDiscountCents = of('REFERRAL_DISCOUNT');
    const promoDiscountCents = of('PROMO_DISCOUNT');
    const tipCents = of('TIP');
    const refundedCents = of('REFUND');
    const creditBackCents = of('CREDIT_ISSUE');
    // A card hold is shown until the card is captured (accept) or the hold is voided. Nothing is held without a card part.
    const noCard = creditCents + referralDiscountCents + promoDiscountCents >= b.priceCents;
    const uncharged = noCard || cardCents > 0 ? 0 : sum(mine, (r) => r.kind === 'HOLD' && !isEscrowLine(r));
    const closed = CLOSED_UNPAID.includes(b.status);
    const heldCents = closed ? 0 : uncharged;
    const releasedHoldCents = closed ? uncharged : 0;
    // Older bookings could give a promo discount back as credit, which was more than was paid.
    const totalCents = Math.max(0, cardCents + creditCents + tipCents - refundedCents - creditBackCents);
    totals = { cardCents, creditCents, referralDiscountCents, promoDiscountCents, heldCents, releasedHoldCents, tipCents, refundedCents, creditBackCents, totalCents };
  } else {
    const transfers = mine.filter((r) => r.kind === 'TRANSFER');
    const fees = mine.filter((r) => r.kind === 'PLATFORM_FEE');
    const tipCents = sum(transfers, (r) => isTipKey(r.idempotencyKey));
    const sessionCents = sum(transfers, (r) => !isTipKey(r.idempotencyKey)) + sum(fees, (r) => !isTipKey(r.idempotencyKey));
    totals = {
      sessionCents,
      feeCents: sum(fees, () => true),
      tipCents,
      payoutCents: sum(transfers, () => true),
      paidOutCents: sum(transfers, (r) => r.status === LEDGER_STATUS.done),
      scheduledCents: sum(transfers, (r) => r.status === LEDGER_STATUS.scheduled || r.status === LEDGER_STATUS.processing),
    };
  }

  return {
    id: b.id,
    bookingId: b.id,
    role,
    bookingStatus: b.status,
    title: b.title,
    counterpart: b.counterpart,
    sessionAt: b.startsAt,
    paidAt: paidAtOf(mine, role),
    createdAt: b.createdAt,
    currency: b.currency,
    priceCents: b.priceCents,
    totals,
    lines: mine
      .filter((r) => r.amountCents > 0 && !isEscrowLine(r))
      .map((r) => ({ id: r.id, kind: r.kind, amountCents: r.amountCents, status: r.status, isTip: isTipKey(r.idempotencyKey), scheduledFor: r.scheduledFor, at: r.createdAt })),
  };
}

const bookingInclude = {
  ledger: { orderBy: { createdAt: 'asc' as const } },
  client: { select: { displayName: true, handle: true } },
  creator: { select: { displayName: true, userId: true } },
};

type TBookingWithLedger = {
  id: string;
  clientId: string;
  creatorId: string;
  status: string;
  startsAt: Date;
  createdAt: Date;
  currency: string;
  priceCents: number;
  promoDiscountCents: number;
  ledger: TLedgerRow[];
  offerTitle: string;
  client: { displayName: string | null; handle: string } | null;
  creator: { displayName: string; userId: string } | null;
};

function toReceipt(b: TBookingWithLedger, userId: string): TReceipt {
  const role: TRole = b.clientId === userId ? 'client' : 'creator';
  const counterpart = role === 'client' ? (b.creator?.displayName ?? null) : (b.client?.displayName ?? b.client?.handle ?? null);
  return buildReceipt({ ...b, title: b.offerTitle ?? null, counterpart }, b.ledger, role, b.creator?.userId);
}

/** Receipts for these bookings, with a promo discount on older ones shown as a discount. */
async function toReceipts(rows: TBookingWithLedger[], userId: string): Promise<TReceipt[]> {
  const ledgers = await splitOldPromos(prisma, rows);
  return rows.map((b, i) => toReceipt({ ...b, ledger: ledgers[i] }, userId));
}

async function partyWhere(userId: string) {
  const profile = await prisma.creatorProfile.findUnique({ where: { userId }, select: { id: true } });
  const or: object[] = [{ clientId: userId, ledger: { some: { kind: { in: CLIENT_KINDS } } } }];
  if (profile) or.push({ creatorId: profile.id, ledger: { some: { kind: 'TRANSFER', userId } } });
  return { OR: or };
}

/** GET /payments/receipts: newest first, for every booking where the user paid or got paid. */
export async function listReceipts(userId: string, page: Page) {
  const where = await partyWhere(userId);
  const [rows, total] = await Promise.all([
    prisma.booking.findMany({ where, include: bookingInclude, orderBy: { createdAt: 'desc' }, skip: page.skip, take: page.limit }),
    prisma.booking.count({ where }),
  ]);
  return { data: await toReceipts(rows as unknown as TBookingWithLedger[], userId), total };
}

/** GET /payments/receipts/:id (id = booking id). Only the client or the creator of the booking. */
export async function getReceipt(userId: string, bookingId: string) {
  const b = (await prisma.booking.findUnique({ where: { id: bookingId }, include: bookingInclude })) as unknown as TBookingWithLedger | null;
  if (!b || (b.clientId !== userId && b.creator?.userId !== userId)) throw new AppError(httpStatus.NOT_FOUND, 'Receipt not found');
  return (await toReceipts([b], userId))[0];
}

// ---------- email ----------

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Plain-text receipt body. */
export function receiptText(r: TReceipt): string {
  const head = [`Booking ${r.bookingId.slice(0, 8).toUpperCase()}${r.title ? ` · ${r.title}` : ''}`, `Session date: ${dayText(r.sessionAt)}`, ...(r.paidAt ? [`${r.role === 'client' ? 'Payment' : 'Payout'} date: ${dayText(r.paidAt)}`] : [])];
  let body: string[];
  if (r.role === 'client') {
    const t = r.totals as TClientTotals;
    body = [
      t.cardCents ? `Card: ${usd(t.cardCents)}` : '',
      t.creditCents ? `Makora credit: ${usd(t.creditCents)}` : '',
      t.referralDiscountCents ? `Creator code discount, paid by Makora: ${usd(t.referralDiscountCents)}` : '',
      t.promoDiscountCents ? `Promo code discount, paid by Makora: ${usd(t.promoDiscountCents)}` : '',
      t.releasedHoldCents ? `Card hold released, not charged: ${usd(t.releasedHoldCents)}` : '',
      t.tipCents ? `Tip: ${usd(t.tipCents)}` : '',
      t.refundedCents ? `Refunded to card: -${usd(t.refundedCents)}` : '',
      t.creditBackCents ? `Returned as credit: -${usd(t.creditBackCents)}` : '',
      `Total paid: ${usd(t.totalCents)}`,
    ];
  } else {
    const t = r.totals as TCreatorTotals;
    body = [
      `Session: ${usd(t.sessionCents)}`,
      `Makora fee: -${usd(t.feeCents)}`,
      t.tipCents ? `Tips: ${usd(t.tipCents)}` : '',
      `You earn: ${usd(t.payoutCents)}`,
      'Paid out to your bank through Stripe after the payout delay.',
    ];
  }
  return [...head, '', ...body.filter(Boolean), '', 'See all receipts in the Makora app: Settings > Receipts.'].join('\n');
}

async function emailOne(userId: string, bookingId: string, subject: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, deletedAt: true } });
  if (!user || user.deletedAt) return;
  const r = await getReceipt(userId, bookingId);
  await sendEmail({ to: user.email, subject, text: receiptText(r) });
}

/**
 * Email receipts after a booking is closed. Released: client and creator. Any other close with
 * money back to the client: client only. A request that was never accepted has no refund, only
 * Makora credit coming back (`captured` false). Never throws; email is best effort.
 */
export async function emailBookingReceipts(bookingId: string, to: string, refundedCents: number, captured = true): Promise<void> {
  try {
    const b = await prisma.booking.findUnique({ where: { id: bookingId }, select: { clientId: true, creatorId: true } });
    if (!b) return;
    if (to === 'RELEASED') {
      const creator = await prisma.creatorProfile.findUnique({ where: { id: b.creatorId }, select: { userId: true } });
      await emailOne(b.clientId, bookingId, 'Your Makora receipt');
      if (creator) await emailOne(creator.userId, bookingId, 'You got paid on Makora');
    } else if (refundedCents > 0) {
      await emailOne(b.clientId, bookingId, captured ? 'Your Makora refund receipt' : 'Your Makora credit is back');
    }
  } catch (err) {
    logger.warn({ err, bookingId }, 'receipt email failed');
  }
}
