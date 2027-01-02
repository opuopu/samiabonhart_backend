import httpStatus from 'http-status';
import type Stripe from 'stripe';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { onceForEvent } from '../../lib/webhookEvent';
import { LEDGER_STATUS } from '../Booking/booking.constant';
import { canTransition } from '../Booking/booking.machine';
import { cancelUnpaidBooking, confirmCardHold } from '../Booking/booking.service';
import { tellThreadStatus } from '../Booking/booking.statusEvent';
import { notifyCreatorJoined } from '../Discovery/discovery.emptyState';
import { settleOpening } from '../CreatorProfile/creatorLive';
import { writeLedger } from './payment.ledger';
import { canReceiveTransfers, getPaymentProvider } from './payment.provider';
import { recordTipPaid } from './payment.tips';
import { confirmSeatPayment, dropPendingSeat, recordSeatChargeback } from '../SeatPayment/seatPayment.service';
import { handleStudioEvent } from '../Studio/studioPayment.service';

// ---------- Connect onboarding (PAY-05) ----------

export async function onboardingLink(userId: string) {
  const creator = await prisma.creatorProfile.findUnique({ where: { userId } });
  if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'Create your creator profile first');
  const provider = getPaymentProvider();
  let accountId = creator.payoutAccountRef;
  if (!accountId) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
    accountId = (await provider.createConnectAccount({ email: user.email, userId })).id;
    await prisma.creatorProfile.update({ where: { id: creator.id }, data: { payoutAccountRef: accountId } });
  }
  return { url: await provider.onboardingLink(accountId) };
}

/** Payouts are ready only when Stripe allows charges, payouts and has the details. */
export function isPayoutReady(a: { chargesEnabled?: boolean | null; payoutsEnabled?: boolean | null; detailsSubmitted?: boolean | null }) {
  return !!(a.chargesEnabled && a.payoutsEnabled && a.detailsSubmitted);
}

/** After the change is saved. Never throws: Stripe would send the event again and find nothing to change. */
async function tellPayoutChange(accountId: string, ready: boolean): Promise<void> {
  try {
    const creator = await prisma.creatorProfile.findFirst({ where: { payoutAccountRef: accountId }, select: { userId: true, status: true } });
    if (!creator || creator.status === 'LEFT') return;
    if (ready) void notifyCreatorJoined(creator.userId); // may be the last step before going live
    else {
      tell(creator.userId, 'payout.action_needed', {}, 'Your payouts need attention',
        'Stripe cannot pay you out right now, so you cannot get new bookings. Open Payouts in the app to fix it. Bookings you already have stay as they are.');
    }
  } catch (err) {
    logger.warn({ err }, 'payout change notice failed');
  }
}

/**
 * Compare-and-set: only writes when the stored value differs. Returns true when a row changed.
 * Payouts lost: the creator is not live any more, so "Available now" ends and they are told (ADR-0025).
 */
async function setPayoutReady(accountId: string, ready: boolean): Promise<boolean> {
  if (!ready) await settleOpening(prisma, { payoutAccountRef: accountId });
  const res = await prisma.creatorProfile.updateMany({
    where: { payoutAccountRef: accountId, payoutReady: !ready },
    data: ready ? { payoutReady: true } : { payoutReady: false, online: false, availableUntil: null },
  });
  if (res.count > 0) await tellPayoutChange(accountId, ready);
  return res.count > 0;
}

export const PAYOUT_SYNC_THROTTLE_MS = 5_000;
const lastPayoutSync = new Map<string, number>();

/** Test hook: forget throttle timestamps. */
export function resetPayoutSyncThrottle(): void {
  lastPayoutSync.clear();
}

/**
 * Fallback for a missed account.updated webhook: ask Stripe directly, at most once per
 * 5 s per creator. Provider errors are logged and the stored value is kept.
 */
async function syncPayoutReady(creatorId: string, accountId: string, stored: boolean): Promise<boolean> {
  const now = Date.now();
  const last = lastPayoutSync.get(creatorId);
  if (last !== undefined && now - last < PAYOUT_SYNC_THROTTLE_MS) return stored;
  lastPayoutSync.set(creatorId, now);
  try {
    const ready = isPayoutReady(await getPaymentProvider().retrieveAccount(accountId));
    if (ready !== stored) await setPayoutReady(accountId, ready);
    return ready;
  } catch (err) {
    logger.warn({ err, creatorId }, 'connect account status check failed');
    return stored;
  }
}

export async function payoutStatus(userId: string) {
  const creator = await prisma.creatorProfile.findUnique({ where: { userId } });
  if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'Create your creator profile first');
  const payoutReady =
    creator.payoutAccountRef && !creator.payoutReady
      ? await syncPayoutReady(creator.id, creator.payoutAccountRef, creator.payoutReady)
      : creator.payoutReady;
  const transfers = await prisma.ledgerEntry.findMany({
    where: { userId, kind: 'TRANSFER' },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  return { hasAccount: !!creator.payoutAccountRef, payoutReady, transfers };
}

// ---------- Webhook (PAY-09) ----------

/**
 * Verify and parse a Stripe webhook. Throws 400 on a bad signature.
 */
export function verifyWebhook(rawBody: Buffer | string | undefined, signature: string | undefined): Stripe.Event {
  if (!rawBody || !signature) throw new AppError(httpStatus.BAD_REQUEST, 'Missing webhook signature');
  try {
    return getPaymentProvider().constructEvent(rawBody, signature);
  } catch {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid webhook signature');
  }
}

/**
 * Apply a Stripe event once. A WebhookEvent row is written first, so a replay is skipped.
 * Inside, money lines are still keyed by `evt:<event id>` and status changes guarded by the
 * current status. Returns false when the event was already applied or is not handled.
 */
export async function handleStripeEvent(event: Stripe.Event): Promise<boolean> {
  const out = await onceForEvent('stripe', event.id, () => applyStripeEvent(event));
  return !out.duplicate && out.result;
}

/** The only events of a connected account that are about the account and not about a Studio payment. */
const ACCOUNT_EVENTS = ['account.updated', 'payout.paid', 'payout.failed'];

async function applyStripeEvent(event: Stripe.Event): Promise<boolean> {
  // Bookings, tips and seats are charged on Makora's own account, so their events never carry `account`.
  if (event.account && !ACCOUNT_EVENTS.includes(event.type)) return handleStudioEvent(event);
  const key = `evt:${event.id}`;
  switch (event.type) {
    case 'account.updated': {
      const acct = event.data.object as Stripe.Account;
      const ready = isPayoutReady({
        chargesEnabled: acct.charges_enabled && canReceiveTransfers(acct),
        payoutsEnabled: acct.payouts_enabled,
        detailsSubmitted: acct.details_submitted,
      });
      return setPayoutReady(acct.id, ready);
    }

    case 'charge.dispute.created': {
      // Chargeback: record it and pause the booking (payout job skips disputed bookings).
      const d = event.data.object as Stripe.Dispute;
      const piId = typeof d.payment_intent === 'string' ? d.payment_intent : d.payment_intent?.id;
      if (!piId) return false;
      const b = await prisma.booking.findUnique({ where: { paymentIntentId: piId } });
      if (!b) return recordSeatChargeback(piId, d.amount, d.currency, d.id);
      let paused = false;
      const applied = await prisma.$transaction(async (tx) => {
        const n = await writeLedger(tx, [
          { bookingId: b.id, userId: b.clientId, kind: 'CHARGEBACK', amountCents: d.amount, currency: d.currency, providerRef: d.id, idempotencyKey: key },
        ]);
        if (n === 0) return false; // already applied
        if (canTransition(b.status, 'DISPUTED')) {
          const moved = await tx.booking.updateMany({ where: { id: b.id, status: b.status }, data: { status: 'DISPUTED' } });
          if (moved.count === 1) {
            paused = true;
            await tx.bookingEvent.create({
              data: { bookingId: b.id, from: b.status, to: 'DISPUTED', actorId: null, meta: { source: 'stripe', disputeId: d.id } },
            });
          }
        }
        return true;
      });
      if (paused) tellThreadStatus(b.id, 'DISPUTED');
      return applied;
    }

    case 'payment_intent.amount_capturable_updated': {
      // Card authorised (manual capture): the request now goes to the creator.
      const pi = event.data.object as Stripe.PaymentIntent;
      // Not a booking: a paid meetup seat or workshop enrolment.
      return (await confirmCardHold(pi.id, pi.amount_capturable)) || confirmSeatPayment(pi.id, pi.amount_capturable);
    }

    case 'payment_intent.succeeded': {
      // Only tips are handled here; booking charges are recorded when the hold is captured.
      const pi = event.data.object as Stripe.PaymentIntent;
      if (pi.metadata?.kind !== 'tip') return false;
      return recordTipPaid(pi, key);
    }

    case 'payment_intent.payment_failed': {
      // The intent stays usable: the client can try another card (GET /bookings/:id/payment-secret).
      // An unpaid request is cleaned up by the expiry job.
      const pi = event.data.object as Stripe.PaymentIntent;
      logger.info({ paymentIntentId: pi.id }, 'card hold attempt failed');
      return false;
    }

    case 'payment_intent.canceled': {
      // Card hold cancelled before accept: cancel the request, credit comes back.
      const pi = event.data.object as Stripe.PaymentIntent;
      return (await cancelUnpaidBooking(pi.id, event.type)) || dropPendingSeat(pi.id);
    }

    case 'payout.paid':
    case 'payout.failed': {
      // Connect payout from the creator's Stripe balance to their bank.
      const p = event.data.object as Stripe.Payout;
      if (!event.account) return false;
      const creator = await prisma.creatorProfile.findFirst({ where: { payoutAccountRef: event.account } });
      if (!creator) return false;
      const n = await writeLedger(prisma, [
        {
          userId: creator.userId,
          kind: 'PAYOUT',
          amountCents: p.amount,
          currency: p.currency,
          providerRef: p.id,
          idempotencyKey: key,
          status: event.type === 'payout.paid' ? LEDGER_STATUS.done : LEDGER_STATUS.failed,
        },
      ]);
      return n > 0;
    }

    default:
      logger.debug({ type: event.type }, 'stripe event ignored');
      return false;
  }
}
