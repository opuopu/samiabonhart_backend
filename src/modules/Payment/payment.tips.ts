import httpStatus from 'http-status';
import type Stripe from 'stripe';
import AppError, { codedError } from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { moneyText } from '../../lib/moneyText';
import { logger } from '../../lib/logger';
import { notify } from '../../lib/notify';
import { prisma } from '../../lib/prisma';
import { LEDGER_STATUS } from '../Booking/booking.constant';
import { rule } from '../Booking/booking.rules';
import { getOrCreateCustomer, sheetCustomer } from './payment.customer';
import { writeLedger } from './payment.ledger';
import { getPaymentProvider, isPaymentConfigured } from './payment.provider';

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

/**
 * Client asks to pay the tip on their review. Safe to call again: same intent comes back.
 * `addCents` sets the tip of a review sent without one. It can be set only once: a booking never has
 * two tip amounts, so two payments can never both go through.
 */
export async function startTipPayment(clientId: string, bookingId: string, addCents?: number) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.clientId !== clientId) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  if (booking.status !== 'RELEASED') throw codedError(httpStatus.BAD_REQUEST, 'You can tip after the booking is completed', 'TIP_NOT_ALLOWED');
  const readReview = () => prisma.review.findUnique({ where: { bookingId_authorId: { bookingId, authorId: clientId } } });
  let review = await readReview();
  if (review && addCents !== undefined && review.tipCents !== addCents) {
    if (!Number.isInteger(addCents) || addCents < MIN_TIP_CENTS) throw codedError(httpStatus.BAD_REQUEST, 'Tip is too small', 'TIP_TOO_SMALL');
    // Before the amount is fixed: it could not be paid, nor changed later.
    if (!isPaymentConfigured()) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now');
    await prisma.review.updateMany({ where: { bookingId, authorId: clientId, tipCents: 0 }, data: { tipCents: addCents } });
    review = await readReview();
    if (review?.tipCents !== addCents) throw codedError(httpStatus.CONFLICT, 'This booking already has a tip with another amount', 'TIP_AMOUNT_SET');
  }
  if (!review || review.tipCents <= 0) throw codedError(httpStatus.BAD_REQUEST, 'Add a tip with your review first', 'NO_TIP');
  if (review.tipCents < MIN_TIP_CENTS) throw codedError(httpStatus.BAD_REQUEST, 'Tip is too small', 'TIP_TOO_SMALL');
  const paid = await prisma.ledgerEntry.findFirst({ where: { idempotencyKey: tipKey(bookingId, 'charge') } });
  if (paid) throw codedError(httpStatus.CONFLICT, 'This tip is already paid', 'TIP_ALREADY_PAID');
  if (!isPaymentConfigured()) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now');

  const provider = getPaymentProvider();
  const sheet = await sheetCustomer(provider, await getOrCreateCustomer(provider, clientId));
  const pi = await provider.createPaymentIntent({
    bookingId,
    customerId: sheet.customerId ?? undefined,
    amountCents: review.tipCents,
    currency: booking.currency,
    // The amount is part of the key, so a changed tip can never reuse an intent for another amount.
    idempotencyKey: `${bookingId}:tip:${review.tipCents}`,
    captureMethod: 'automatic',
    metadata: { kind: 'tip', clientId },
  });
  // So the payment can be checked with Stripe when the webhook does not arrive.
  await prisma.review.updateMany({ where: { bookingId, authorId: clientId }, data: { tipPaymentIntentId: pi.id, tipStartedAt: new Date() } });
  return { clientSecret: pi.clientSecret, ...sheet, amountCents: review.tipCents, currency: booking.currency };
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
