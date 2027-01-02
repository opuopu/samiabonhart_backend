import { randomUUID } from 'crypto';
import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { notify } from '../../lib/notify';
import { prisma } from '../../lib/prisma';
import { LEDGER_STATUS } from '../Booking/booking.constant';
import { writeLedger } from '../Payment/payment.ledger';
import { getOrCreateCustomer, NO_SHEET_CUSTOMER, sheetCustomer, sheetCustomerForIntent } from '../Payment/payment.customer';
import { getPaymentProvider, isPaymentConfigured } from '../Payment/payment.provider';
import { tellHostOfRsvp } from '../Meetup/meetup.notify';
import { seatRule } from './seatPayment.rules';
import { eventSeats, findSeatByIntent, pendingSeatsBefore, removePendingSeat, setSeatStatus, startedPaidSeats, TSeat, TSeatKind } from './seatPayment.store';

// Paid meetup seats and workshop enrolments (COMM-07, COMM-02).
// Card is authorised with the payment sheet, captured when Stripe confirms the hold (webhook),
// and written to the ledger as CHARGE. Refunds are REFUND lines. After the event starts the
// settlement job writes PLATFORM_FEE + a scheduled TRANSFER to the host, paid by the payout job.
// Ledger keys: `<kind>:<eventId>:<paymentIntentId>:<step>`, so every money move is written once.

type Tx = Prisma.TransactionClient;

const CURRENCY = 'usd';
const HOUR = 3_600_000;

const unavailable = () => new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now. Please try again later.');

export const seatKey = (kind: TSeatKind, eventId: string, paymentIntentId: string) => `${kind}:${eventId}:${paymentIntentId}`;

/** Transfer group and chargeback key for a seat TRANSFER line (used by the payout job). Null for other lines. */
export function seatTransferInfo(idempotencyKey: string | null) {
  const m = /^(meetup|workshop):([^:]+):([^:]+):transfer$/.exec(idempotencyKey ?? '');
  if (!m) return null;
  const base = `${m[1]}:${m[2]}:${m[3]}`;
  return { transferGroup: `${m[1]}:${m[2]}`, chargebackKey: `${base}:chargeback` };
}

/** 503 before anything is written when the seat needs a card and Stripe is not set up. */
export function assertCardPayments() {
  if (!isPaymentConfigured()) throw unavailable();
}

/** Money already taken for a seat: charged minus refunded, from the ledger. */
export async function seatMoney(db: Tx | typeof prisma, key: string) {
  const lines = await db.ledgerEntry.findMany({
    where: { idempotencyKey: { in: [`${key}:charge`, `${key}:refund_member`, `${key}:refund_cancel`] } },
    select: { kind: true, amountCents: true },
  });
  let chargedCents = 0;
  let refundedCents = 0;
  for (const l of lines) {
    if (l.kind === 'CHARGE') chargedCents += l.amountCents;
    if (l.kind === 'REFUND') refundedCents += l.amountCents;
  }
  return { chargedCents, refundedCents, keptCents: chargedCents - refundedCents };
}

/**
 * Open a card payment for a seat and run `write` to save the PENDING seat with the intent id.
 * If saving fails the intent is cancelled, so nothing is left half done.
 */
export async function openSeatPayment(
  kind: TSeatKind,
  eventId: string,
  userId: string,
  amountCents: number,
  write: (tx: Tx, paymentIntentId: string) => Promise<void>,
) {
  assertCardPayments();
  const provider = getPaymentProvider();
  // Customer and sheet key first, so a failure here leaves no intent behind (T-060).
  const sheet = await sheetCustomer(provider, await getOrCreateCustomer(provider, userId));
  const pi = await provider.createPaymentIntent({
    bookingId: `${kind}:${eventId}`,
    customerId: sheet.customerId ?? undefined,
    amountCents,
    currency: CURRENCY,
    idempotencyKey: `${kind}:${eventId}:${userId}:pi:${randomUUID()}`,
    metadata: { kind, eventId, userId },
  });
  if (!pi.clientSecret) {
    await provider.cancel(pi.id, `${seatKey(kind, eventId, pi.id)}:void`).catch(() => undefined);
    throw unavailable();
  }
  try {
    await prisma.$transaction((tx) => write(tx, pi.id));
  } catch (err) {
    await provider.cancel(pi.id, `${seatKey(kind, eventId, pi.id)}:void`).catch(() => undefined);
    throw err;
  }
  return { clientSecret: pi.clientSecret, ...sheet, amountCents };
}

/** Member reopens the payment sheet for a seat that is still unpaid. */
export async function resumeSeatPayment(paymentIntentId: string, userId: string) {
  assertCardPayments();
  const provider = getPaymentProvider();
  const pi = await provider.getClientSecret(paymentIntentId);
  // Card already held (webhook on its way) or intent gone: nothing to pay into.
  if (['requires_capture', 'succeeded', 'processing', 'canceled'].includes(pi.status)) return { clientSecret: null, ...NO_SHEET_CUSTOMER };
  if (!pi.clientSecret) return { clientSecret: null, ...NO_SHEET_CUSTOMER };
  return { clientSecret: pi.clientSecret, ...(await sheetCustomerForIntent(provider, userId, pi.customerId)) };
}

/**
 * Webhook `payment_intent.amount_capturable_updated` for a seat: capture the card, mark the seat
 * PAID and write the CHARGE line. Returns false if the intent is not a pending seat.
 */
export async function confirmSeatPayment(paymentIntentId: string, amountCapturableCents: number, now = new Date()) {
  const seat = await findSeatByIntent(paymentIntentId);
  if (!seat || seat.paymentStatus !== 'PENDING') return false;
  const key = seatKey(seat.kind, seat.eventId, paymentIntentId);
  const provider = getPaymentProvider();
  if (seat.cancelled || seat.startsAt.getTime() <= now.getTime()) {
    await provider.cancel(paymentIntentId, `${key}:void`);
    await removePendingSeat(prisma, seat.kind, paymentIntentId);
    return true;
  }
  if (amountCapturableCents !== seat.amountCents) {
    logger.error({ paymentIntentId, amountCapturableCents, amountCents: seat.amountCents }, 'seat hold amount does not match');
    return false;
  }
  // Throws on failure, so Stripe retries the webhook.
  await provider.capture(paymentIntentId, `${key}:capture`);
  const paid = await prisma.$transaction(async (tx) => {
    if ((await setSeatStatus(tx, seat.kind, paymentIntentId, 'PENDING', 'PAID')) === 0) return false;
    await writeLedger(tx, [
      { userId: seat.userId, kind: 'CHARGE', amountCents: seat.amountCents, currency: CURRENCY, providerRef: paymentIntentId, idempotencyKey: `${key}:charge` },
    ]);
    return true;
  });
  if (paid && seat.kind === 'meetup') await tellHostOfRsvp(seat.eventId, seat.userId);
  return paid;
}

/** Webhook `payment_intent.canceled` for a seat: free the place. */
export async function dropPendingSeat(paymentIntentId: string) {
  const seat = await findSeatByIntent(paymentIntentId);
  if (!seat || seat.paymentStatus !== 'PENDING') return false;
  return (await removePendingSeat(prisma, seat.kind, paymentIntentId)) > 0;
}

/** Webhook `charge.dispute.created` for a seat: record the chargeback so the host transfer waits. */
export async function recordSeatChargeback(paymentIntentId: string, amountCents: number, currency: string, disputeId: string) {
  const seat = await findSeatByIntent(paymentIntentId);
  if (!seat) return false;
  const n = await writeLedger(prisma, [
    {
      userId: seat.userId,
      kind: 'CHARGEBACK',
      amountCents,
      currency,
      providerRef: disputeId,
      idempotencyKey: `${seatKey(seat.kind, seat.eventId, paymentIntentId)}:chargeback`,
    },
  ]);
  return n > 0;
}

type TRefundTag = 'member' | 'cancel';

/**
 * Refund part or all of a paid seat. The seat is claimed (PAID -> REFUNDED) before Stripe is called,
 * so two requests cannot refund twice; if Stripe fails the claim is undone.
 */
async function refundSeat(seat: TSeat, refundCents: number, tag: TRefundTag) {
  const piId = seat.paymentIntentId;
  if (!piId) return 0;
  const key = seatKey(seat.kind, seat.eventId, piId);
  const lineKey = `${key}:refund_${tag}`;
  const claimed = seat.paymentStatus === 'PAID';
  if (claimed && (await setSeatStatus(prisma, seat.kind, piId, 'PAID', 'REFUNDED')) === 0) return 0;
  if (refundCents <= 0) return 0;
  if (await prisma.ledgerEntry.findFirst({ where: { idempotencyKey: lineKey } })) return 0;
  let refundId: string;
  try {
    refundId = (await getPaymentProvider().refund({ paymentIntentId: piId, amountCents: refundCents, idempotencyKey: lineKey })).id;
  } catch (err) {
    if (claimed) await setSeatStatus(prisma, seat.kind, piId, 'REFUNDED', 'PAID');
    logger.error({ err, paymentIntentId: piId }, 'seat refund failed');
    throw new AppError(httpStatus.BAD_GATEWAY, 'We could not refund the card right now. Please try again.');
  }
  const written = await writeLedger(prisma, [
    { userId: seat.userId, kind: 'REFUND', amountCents: refundCents, currency: CURRENCY, providerRef: refundId, idempotencyKey: lineKey },
  ]);
  // Two runs at the same moment share one refund at Stripe; only the one that wrote the line counts it.
  return written > 0 ? refundCents : 0;
}

/** Cancel an unpaid seat: void the card authorisation and free the place. */
async function voidPendingSeat(seat: TSeat, step: string) {
  const piId = seat.paymentIntentId;
  if (!piId) return;
  try {
    await getPaymentProvider().cancel(piId, `${seatKey(seat.kind, seat.eventId, piId)}:${step}`);
  } catch (err) {
    logger.warn({ err, paymentIntentId: piId }, 'seat payment could not be cancelled');
    throw new AppError(httpStatus.CONFLICT, 'Your payment is being processed. Try again in a minute.');
  }
  await removePendingSeat(prisma, seat.kind, piId);
}

/** How much a member gets back when they cancel now. Full refund if early enough, else SEAT_LATE_REFUND_RATE. */
export async function memberRefundCents(amountCents: number, startsAt: Date, now = new Date()) {
  const hoursLeft = (startsAt.getTime() - now.getTime()) / HOUR;
  if (hoursLeft >= (await seatRule('SEAT_FULL_REFUND_HOURS'))) return amountCents;
  const rate = Math.min(1, Math.max(0, await seatRule('SEAT_LATE_REFUND_RATE')));
  return Math.floor(amountCents * rate);
}

/** A member leaves a card seat (paid or still unpaid). Returns the refund in cents. */
export async function leavePaidSeat(seat: TSeat, now = new Date()) {
  if (seat.paymentStatus === 'PENDING') {
    assertCardPayments();
    await voidPendingSeat(seat, 'void');
    return { refundCents: 0 };
  }
  if (seat.paymentStatus !== 'PAID') return { refundCents: 0 };
  if (seat.startsAt.getTime() <= now.getTime()) throw new AppError(httpStatus.BAD_REQUEST, 'This has already started.');
  const refundCents = seat.fullRefund ? seat.amountCents : await memberRefundCents(seat.amountCents, seat.startsAt, now);
  if (refundCents > 0) assertCardPayments();
  return { refundCents: await refundSeat(seat, refundCents, 'member') };
}

/** True when cancelling this event will need Stripe calls. */
export async function eventNeedsStripe(kind: TSeatKind, eventId: string) {
  for (const s of await eventSeats(kind, eventId)) {
    if (s.paymentStatus === 'PAID' || s.paymentStatus === 'PENDING') return true;
    if (s.paymentStatus === 'REFUNDED' && s.paymentIntentId) {
      if ((await seatMoney(prisma, seatKey(kind, eventId, s.paymentIntentId))).keptCents > 0) return true;
    }
  }
  return false;
}

/** True when somebody has or is paying for a seat, or money of a late canceller is still kept. */
export async function hasBookedSeats(kind: TSeatKind, eventId: string) {
  return (await eventSeats(kind, eventId)).some((s) => s.paymentStatus !== 'REFUNDED') || (await eventNeedsStripe(kind, eventId));
}

/**
 * Host or admin cancelled the event: everyone gets all their money back (also what a late
 * canceller had kept), unpaid seats are voided. Safe to run again after a partial failure.
 * `who` says who cancelled and why. People with a free seat are told on the `first` run only. Called by closeEvent.
 */
export async function refundEvent(kind: TSeatKind, eventId: string, title: string, say: { who: string; first: boolean }) {
  let refundCents = 0;
  let people = 0;
  const tellSeat = (userId: string, cents: number) => {
    people++;
    void notify(userId, `payment.${kind}_cancelled`, { [`${kind}Id`]: eventId, refundCents: cents }, {
      title: `${title} is cancelled`,
      body: cents > 0 ? `${say.who} Your money is on its way back to your card.` : say.who,
    }).catch((err) => logger.warn({ err, eventId }, 'cancel notification failed'));
  };
  const seats = await eventSeats(kind, eventId);
  if (say.first) for (const s of seats) if (s.paymentStatus === 'FREE') tellSeat(s.userId, 0);
  for (const seat of seats) {
    if (seat.paymentStatus === 'PENDING') {
      await voidPendingSeat(seat, 'cancel');
      continue;
    }
    let cents = 0;
    if (seat.paymentStatus === 'PAID') cents = await refundSeat(seat, seat.amountCents, 'cancel');
    else if (seat.paymentStatus === 'REFUNDED' && seat.paymentIntentId) {
      const kept = (await seatMoney(prisma, seatKey(kind, eventId, seat.paymentIntentId))).keptCents;
      cents = await refundSeat(seat, kept, 'cancel');
    }
    refundCents += cents;
    if (cents > 0) tellSeat(seat.userId, cents);
  }
  return { refundCents, people };
}

/** Job: release seats that stayed unpaid longer than SEAT_HOLD_MINUTES. */
export async function expireSeatHolds(now = new Date()) {
  if (!isPaymentConfigured()) return 0;
  const cutoff = new Date(now.getTime() - (await seatRule('SEAT_HOLD_MINUTES')) * 60_000);
  const provider = getPaymentProvider();
  let done = 0;
  for (const seat of await pendingSeatsBefore(cutoff)) {
    const piId = seat.paymentIntentId;
    if (!piId) continue;
    try {
      const pi = await provider.getClientSecret(piId);
      // Card held or being captured: the webhook finishes it.
      if (['requires_capture', 'succeeded', 'processing'].includes(pi.status)) continue;
      if (pi.status !== 'canceled') await provider.cancel(piId, `${seatKey(seat.kind, seat.eventId, piId)}:expire`);
      done += await removePendingSeat(prisma, seat.kind, piId);
    } catch (err) {
      logger.warn({ err, paymentIntentId: piId }, 'seat hold expiry skipped');
    }
  }
  return done;
}

/** Look back this far for started events that still need settling. */
const SETTLE_LOOKBACK_MS = 30 * 24 * HOUR;

/**
 * Job: once an event has started, split what was kept from each seat into the Makora fee
 * (MEETUP_FEE_PERCENT / WORKSHOP_FEE_PERCENT) and a scheduled TRANSFER to the host.
 */
export async function settleSeats(now = new Date()) {
  const seats = await startedPaidSeats(new Date(now.getTime() - SETTLE_LOOKBACK_MS), now);
  if (!seats.length) return 0;
  const percent = {
    meetup: await seatRule('MEETUP_FEE_PERCENT'),
    workshop: await seatRule('WORKSHOP_FEE_PERCENT'),
  };
  const payoutAt = new Date(now.getTime() + (await seatRule('PAYOUT_DELAY_HOURS')) * HOUR);
  let done = 0;
  for (const seat of seats) {
    const key = seatKey(seat.kind, seat.eventId, seat.paymentIntentId as string);
    const settled = await prisma.ledgerEntry.findFirst({ where: { idempotencyKey: { in: [`${key}:fee`, `${key}:transfer`] } } });
    if (settled) continue;
    const { keptCents } = await seatMoney(prisma, key);
    if (keptCents <= 0) continue;
    const { feeCents, hostCents } = splitSeat(keptCents, percent[seat.kind]);
    const n = await writeLedger(prisma, [
      { kind: 'PLATFORM_FEE', amountCents: feeCents, currency: CURRENCY, idempotencyKey: `${key}:fee` },
      {
        userId: seat.hostId,
        kind: 'TRANSFER',
        amountCents: hostCents,
        currency: CURRENCY,
        idempotencyKey: `${key}:transfer`,
        scheduledFor: payoutAt,
        status: LEDGER_STATUS.scheduled,
      },
    ]);
    if (n > 0) done++;
  }
  return done;
}

/** Fee is rounded to the cent; the host gets the rest, so the two always add up. */
export function splitSeat(keptCents: number, feePercent: number) {
  const p = Math.min(100, Math.max(0, feePercent));
  const feeCents = Math.round((keptCents * p) / 100);
  return { feeCents, hostCents: keptCents - feeCents };
}
