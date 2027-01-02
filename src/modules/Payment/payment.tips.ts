import { randomUUID } from 'crypto';
import httpStatus from 'http-status';
import type Stripe from 'stripe';
import AppError, { codedError } from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { moneyText } from '../../lib/moneyText';
import { logger } from '../../lib/logger';
import { notify } from '../../lib/notify';
import { prisma } from '../../lib/prisma';
import { hiddenByBlock } from '../Block/block.hides';
import { LEDGER_STATUS } from '../Booking/booking.constant';
import { rule } from '../Booking/booking.rules';
import { getOrCreateCustomer, sheetCustomer } from './payment.customer';
import { writeLedger } from './payment.ledger';
import { getPaymentProvider, isPaymentConfigured, type PaymentProvider } from './payment.provider';

// PAY-07: the client tips after a RELEASED booking. The tip is stored on the client's review,
// charged as its own PaymentIntent (captured at once), and on payment_intent.succeeded written
// to the ledger as TIP in, PLATFORM_FEE (TIP_FEE_RATE, default 0) and a scheduled TRANSFER out.

/** Stripe's smallest card charge in USD. */
export const MIN_TIP_CENTS = 50;
const HOUR = 3_600_000;

export const tipKey = (bookingId: string, part: 'charge' | 'fee' | 'transfer') => `${bookingId}:tip:${part}`;
export const isTipKey = (key?: string | null) => !!key && key.includes(':tip:');

export async function tipFeeRate(): Promise<number> {
  try {
    const v = Number(await getBusinessRule<unknown>('TIP_FEE_RATE'));
    if (Number.isFinite(v) && v >= 0 && v < 1) return v;
  } catch (err) {
    if (!(err instanceof Error && err.message.includes('is not set'))) throw err;
  }
  return 0;
}

/** Split a tip into Makora fee and creator share. Integer cents; the creator gets the rounding. */
export function splitTip(tipCents: number, feeRate: number) {
  if (!Number.isInteger(tipCents) || tipCents < 0) throw new Error(`Tip must be integer cents: ${tipCents}`);
  const feeCents = Math.floor(tipCents * feeRate);
  return { feeCents, creatorCents: tipCents - feeCents };
}

/** Stripe is asked up to four times while the review row is locked. */
const TIP_TX = { maxWait: 10_000, timeout: 60_000 } as const;
/** An intent the client can still pay with. */
const UNPAID = ['requires_payment_method', 'requires_confirmation', 'requires_action'];

const alreadyPaid = () => codedError(httpStatus.CONFLICT, 'This tip is already paid', 'TIP_ALREADY_PAID');
const inProgress = () => codedError(httpStatus.CONFLICT, 'Your tip is being paid right now. Please check again in a moment.', 'TIP_IN_PROGRESS');

/**
 * What is left of the payment started before: still payable, done, or gone for good.
 * With `close` a payable one is cancelled first, so nothing can be paid on it any more.
 */
async function earlierPayment(provider: PaymentProvider, id: string, close: boolean): Promise<{ left: 'OPEN' | 'PAID' | 'GONE'; clientSecret?: string | null }> {
  const read = await provider.getClientSecret(id);
  let { status } = read;
  if (close && UNPAID.includes(status)) {
    try {
      // A fresh key each time: Stripe would repeat an old refusal for a day.
      await provider.cancel(id, `${id}:tip-cancel:${randomUUID()}`);
      return { left: 'GONE' };
    } catch (err) {
      // Paid or being paid in this very moment, or only the answer was lost.
      ({ status } = await provider.getClientSecret(id));
      if (UNPAID.includes(status)) throw err;
    }
  }
  if (status === 'canceled') return { left: 'GONE' };
  if (status === 'succeeded') return { left: 'PAID' };
  if (!UNPAID.includes(status)) throw inProgress();
  return { left: 'OPEN', clientSecret: read.clientSecret };
}

/**
 * Client asks to pay the tip on their review. Safe to call again: the same payment comes back.
 * `wantedCents` sets the tip of a review sent without one, or changes a tip that is not paid yet.
 * A booking never has two payable tips: everything runs under a lock on the review, and the earlier
 * payment is cancelled at Stripe before a new one is made.
 */
export async function startTipPayment(clientId: string, bookingId: string, wantedCents?: number) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.clientId !== clientId) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  if (booking.status !== 'RELEASED') throw codedError(httpStatus.BAD_REQUEST, 'You can tip after the booking is completed', 'TIP_NOT_ALLOWED');
  const where = { bookingId_authorId: { bookingId, authorId: clientId } };
  const first = await prisma.review.findUnique({ where });
  const asked = wantedCents ?? first?.tipCents ?? 0;
  if (!first || (wantedCents === undefined && asked <= 0)) throw codedError(httpStatus.BAD_REQUEST, 'Add a tip with your review first', 'NO_TIP');
  if (!Number.isInteger(asked) || asked < MIN_TIP_CENTS) throw codedError(httpStatus.BAD_REQUEST, 'Tip is too small', 'TIP_TOO_SMALL');
  const paidRow = () => prisma.ledgerEntry.findFirst({ where: { idempotencyKey: tipKey(bookingId, 'charge') } });
  if (await paidRow()) throw alreadyPaid();
  const creator = await prisma.creatorProfile.findUnique({ where: { id: booking.creatorId }, select: { userId: true } });
  if (!creator || (await hiddenByBlock(clientId, creator.userId))) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  if (!isPaymentConfigured()) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now');

  const provider = getPaymentProvider();
  const sheet = await sheetCustomer(provider, await getOrCreateCustomer(provider, clientId));
  const res = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 AS "ok" FROM "reviews" WHERE "bookingId" = ${bookingId} AND "authorId" = ${clientId} FOR UPDATE`;
    const review = await tx.review.findUnique({ where });
    if (!review) throw codedError(httpStatus.BAD_REQUEST, 'Add a tip with your review first', 'NO_TIP');
    const amountCents = wantedCents ?? review.tipCents;
    const before = review.tipPaymentIntentId;
    if (before) {
      const { left, clientSecret } = await earlierPayment(provider, before, amountCents !== review.tipCents);
      if (left === 'PAID') return { paidId: before };
      if (left === 'OPEN') return { clientSecret: clientSecret ?? null, amountCents };
    }
    const pi = await provider.createPaymentIntent({
      bookingId,
      customerId: sheet.customerId ?? undefined,
      amountCents,
      currency: booking.currency,
      // The amount and the payment it replaces are part of the key, so a cancelled one never comes back.
      idempotencyKey: `${bookingId}:tip:${amountCents}${before ? `:after:${before}` : ''}`,
      captureMethod: 'automatic',
      metadata: { kind: 'tip', clientId },
    });
    // Amount and payment are saved together, before the client can pay. Also lets the payment be checked without the webhook.
    await tx.review.update({ where, data: { tipCents: amountCents, tipPaymentIntentId: pi.id, tipStartedAt: new Date() } });
    return { clientSecret: pi.clientSecret, amountCents };
  }, TIP_TX);

  if (res.paidId !== undefined) {
    // Paid earlier and we had not heard of it yet.
    const pi = await provider.getPaymentIntent(res.paidId);
    await recordTipPaid({ id: pi.id, amount: pi.amountCents, amount_received: pi.receivedCents, currency: pi.currency, metadata: pi.metadata }, `check:${pi.id}`);
    throw alreadyPaid();
  }
  return { clientSecret: res.clientSecret, ...sheet, amountCents: res.amountCents, currency: booking.currency };
}

type TTipIntent = Pick<Stripe.PaymentIntent, 'id' | 'amount' | 'amount_received' | 'currency' | 'metadata'>;

/** Webhook or our own check: a tip intent succeeded. Writes the ledger once and tells the creator. */
export async function recordTipPaid(pi: TTipIntent, eventKey: string): Promise<boolean> {
  const bookingId = pi.metadata?.bookingId;
  if (!bookingId) return false;
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) return false;
  const creator = await prisma.creatorProfile.findUnique({ where: { id: booking.creatorId } });
  if (!creator) return false;
  const amount = pi.amount_received || pi.amount;
  const { feeCents, creatorCents } = splitTip(amount, await tipFeeRate());
  const payoutAt = new Date(Date.now() + (await rule('PAYOUT_DELAY_HOURS')) * HOUR);
  const currency = pi.currency || booking.currency;

  const n = await prisma.$transaction((tx) =>
    writeLedger(tx, [
      { bookingId, userId: booking.clientId, kind: 'TIP', amountCents: amount, currency, providerRef: pi.id, idempotencyKey: tipKey(bookingId, 'charge') },
      { bookingId, kind: 'PLATFORM_FEE', amountCents: feeCents, currency, idempotencyKey: tipKey(bookingId, 'fee') },
      {
        bookingId,
        userId: creator.userId,
        kind: 'TRANSFER',
        amountCents: creatorCents,
        currency,
        idempotencyKey: tipKey(bookingId, 'transfer'),
        scheduledFor: payoutAt,
        status: LEDGER_STATUS.scheduled,
      },
    ]),
  );
  if (n === 0) return false;
  logger.info({ bookingId, amount, eventKey }, 'tip recorded');
  void notify(creator.userId, 'payment.tip', { bookingId, amountCents: creatorCents }, {
    title: 'You got a tip',
    body: `A client tipped you ${moneyText(creatorCents)}. It is paid out with your next transfer.`,
  }).catch((err: unknown) => logger.warn({ err, bookingId }, 'tip notification failed'));
  return true;
}
