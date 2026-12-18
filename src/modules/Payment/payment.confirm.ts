import httpStatus from 'http-status';
import type { Booking } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { cardPartOf, confirmCardHold, getBooking, pendingHoldIds } from '../Booking/booking.service';
import { finishPaidChatOffer } from '../ChatOffer/chatOffer.accept';
import { viewChatOffer } from '../ChatOffer/chatOffer.service';
import { confirmSeatPayment, seatKey } from '../SeatPayment/seatPayment.service';
import { findSeat, pendingSeatsBefore, TSeat, TSeatKind } from '../SeatPayment/seatPayment.store';
import { getPaymentProvider, isPaymentConfigured, PaymentState } from './payment.provider';
import { recordTipPaid, tipKey } from './payment.tips';

// Payments must not depend on the webhook arriving. After the payment sheet the app asks the server to check,
// and a minute job checks the rest. The server always reads the payment from Stripe itself, compares it with
// our own row and then runs the same handler as the webhook. The handlers write once, so order does not matter.

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Per kind of payment, per run of the job. */
const BATCH = 50;

const notFound = (what: string) => new AppError(httpStatus.NOT_FOUND, `${what} not found`);

/** Read a payment from Stripe and make sure it is the one our row describes. `ref` is the booking or event it was made for. */
async function readPayment(paymentIntentId: string, expect: { ref: string; amountCents: number; currency: string; metadata?: Record<string, string> }): Promise<PaymentState> {
  if (!isPaymentConfigured()) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now');
  let pi: PaymentState;
  try {
    pi = await getPaymentProvider().getPaymentIntent(paymentIntentId);
  } catch (err) {
    logger.warn({ err, paymentIntentId }, 'payment check failed');
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'We could not check your payment. Please try again in a moment');
  }
  const same =
    pi.id === paymentIntentId &&
    pi.amountCents === expect.amountCents &&
    pi.currency.toLowerCase() === expect.currency.toLowerCase() &&
    pi.metadata.bookingId === expect.ref &&
    Object.entries(expect.metadata ?? {}).every(([k, v]) => pi.metadata[k] === v);
  if (!same) {
    logger.error({ paymentIntentId, expect, got: { id: pi.id, amountCents: pi.amountCents, currency: pi.currency, ref: pi.metadata.bookingId } }, 'payment does not match our row');
    throw new AppError(httpStatus.CONFLICT, 'This payment does not match. Please contact support');
  }
  return pi;
}

// ---------- one payment ----------

/** Booking or chat offer payment: the card hold. Returns true when something was confirmed by this call. */
export async function checkBookingPayment(b: Booking, now = new Date()): Promise<boolean> {
  if (b.status !== 'REQUESTED' || !b.paymentIntentId || b.acceptClaimedAt) return false;
  if ((await pendingHoldIds([b])).size === 0) return b.chatOfferId ? finishPaidChatOffer(b.id, now) : false;
  const pi = await readPayment(b.paymentIntentId, { ref: b.id, amountCents: await cardPartOf(b), currency: b.currency });
  return pi.status === 'requires_capture' ? confirmCardHold(pi.id, pi.capturableCents, now) : false;
}

/** Meetup or workshop seat. The card is held first and captured here, as in the webhook. */
async function checkSeatPayment(s: TSeat, now: Date): Promise<boolean> {
  if (s.paymentStatus !== 'PENDING' || !s.paymentIntentId) return false;
  const pi = await readPayment(s.paymentIntentId, {
    ref: `${s.kind}:${s.eventId}`, amountCents: s.amountCents, currency: 'usd', metadata: { userId: s.userId },
  });
  if (pi.status === 'requires_capture') return confirmSeatPayment(pi.id, pi.capturableCents, now);
  // Captured before, but saving it failed: the same capture key gives the first answer again.
  if (pi.status === 'succeeded') return confirmSeatPayment(pi.id, pi.receivedCents, now);
  return false;
}

const tipPaid = async (bookingId: string) => !!(await prisma.ledgerEntry.findFirst({ where: { idempotencyKey: tipKey(bookingId, 'charge') } }));

async function checkTipPayment(r: { bookingId: string; tipCents: number; tipPaymentIntentId: string | null }, currency: string): Promise<boolean> {
  if (!r.tipPaymentIntentId || (await tipPaid(r.bookingId))) return false;
  const pi = await readPayment(r.tipPaymentIntentId, { ref: r.bookingId, amountCents: r.tipCents, currency, metadata: { kind: 'tip' } });
  if (pi.status !== 'succeeded') return false;
  return recordTipPaid({ id: pi.id, amount: pi.amountCents, amount_received: pi.receivedCents, currency: pi.currency, metadata: pi.metadata }, `check:${pi.id}`);
}

// ---------- asked by the app, after the payment sheet ----------

/** The client's booking, as GET /bookings/:id shows it. */
export async function confirmBookingPayment(userId: string, bookingId: string) {
  const b = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!b || b.clientId !== userId) throw notFound('Booking');
  await checkBookingPayment(b);
  return getBooking(userId, bookingId);
}

export async function confirmChatOfferPayment(userId: string, chatOfferId: string) {
  const o = await prisma.chatOffer.findUnique({ where: { id: chatOfferId } });
  if (!o || o.clientId !== userId) throw notFound('Offer');
  const payment = await prisma.booking.findFirst({ where: { chatOfferId }, orderBy: { createdAt: 'desc' } });
  if (payment) await checkBookingPayment(payment);
  const fresh = (await prisma.chatOffer.findUnique({ where: { id: chatOfferId } })) ?? o;
  const bookingId = fresh.acceptedBookingId ?? payment?.id;
  return { offer: await viewChatOffer(fresh), booking: bookingId ? await getBooking(userId, bookingId) : null };
}

export async function confirmSeat(userId: string, kind: TSeatKind, eventId: string) {
  const seat = await findSeat(kind, eventId, userId);
  if (!seat) throw notFound('Seat');
  await checkSeatPayment(seat, new Date());
  // Gone when the event was cancelled or started before the payment: the card was released.
  const after = await findSeat(kind, eventId, userId);
  return { paymentStatus: after?.paymentStatus ?? null, paymentPending: after?.paymentStatus === 'PENDING', amountCents: seat.amountCents };
}

export async function confirmTip(userId: string, bookingId: string) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.clientId !== userId) throw notFound('Booking');
  const review = await prisma.review.findUnique({ where: { bookingId_authorId: { bookingId, authorId: userId } } });
  if (!review || review.tipCents <= 0) throw notFound('Tip');
  await checkTipPayment(review, booking.currency);
  return { paid: await tipPaid(bookingId), amountCents: review.tipCents, currency: booking.currency };
}

// ---------- minute job ----------

/** Card payments of ours that nobody confirmed, 1 minute to 24 hours old, oldest first. Safe to run twice. */
export async function confirmMissedPayments(now = new Date()): Promise<number> {
  if (!isPaymentConfigured()) return 0;
  const from = new Date(now.getTime() - DAY);
  const to = new Date(now.getTime() - MINUTE);
  const age = { gte: from, lte: to };
  const [bookings, seats, tips] = await Promise.all([
    prisma.booking.findMany({
      where: { status: 'REQUESTED', paymentIntentId: { not: null }, acceptClaimedAt: null, createdAt: age, ledger: { none: { kind: 'HOLD' } } },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
    }),
    pendingSeatsBefore(to, BATCH, from),
    prisma.review.findMany({
      where: { tipPaymentIntentId: { not: null }, tipStartedAt: age, booking: { ledger: { none: { kind: 'TIP' } } } },
      orderBy: { tipStartedAt: 'asc' },
      take: BATCH,
    }),
  ]);
  let done = 0;
  const check = async (what: object, run: () => Promise<boolean>) => {
    try {
      if (await run()) done++;
    } catch (err) {
      logger.warn({ err, ...what }, 'payment check skipped');
    }
  };
  for (const b of bookings) await check({ bookingId: b.id }, () => checkBookingPayment(b, now));
  for (const s of seats) await check({ seat: seatKey(s.kind, s.eventId, s.paymentIntentId ?? '') }, () => checkSeatPayment(s, now));
  for (const r of tips) {
    await check({ tipFor: r.bookingId }, async () => {
      const b = await prisma.booking.findUnique({ where: { id: r.bookingId }, select: { currency: true } });
      return !!b && checkTipPayment(r, b.currency);
    });
  }
  return done;
}
