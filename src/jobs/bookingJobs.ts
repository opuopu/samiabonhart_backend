import { logger } from '../lib/logger';
import { notify } from '../lib/notify';
import { tell } from '../lib/tell';
import { onceForEvent } from '../lib/webhookEvent';
import { prisma } from '../lib/prisma';
import { LEDGER_STATUS } from '../modules/Booking/booking.constant';
import { AWAITING_DELIVERY } from '../modules/Booking/booking.delivery';
import { rule } from '../modules/Booking/booking.rules';
import { ACCEPT_CLAIM_STALE_MS } from '../modules/Booking/booking.constant';
import { closeSiblings, expireBooking, recoverClaim, refundUndelivered, releaseBooking, retryVoid } from '../modules/Booking/booking.service';
import { getPaymentProvider } from '../modules/Payment/payment.provider';
import { seatTransferInfo } from '../modules/SeatPayment/seatPayment.service';

// Every job is safe to run twice: status changes are guarded by the current status,
// ledger lines by idempotency keys, and transfers by a claim plus a Stripe idempotency key.

const BATCH = 100;

/** Requests with no answer in time → EXPIRED, card hold released (BOOK-04). */
export async function runExpiry(now = new Date()): Promise<number> {
  const due = await prisma.booking.findMany({
    where: { status: 'REQUESTED', expiresAt: { lte: now } },
    select: { id: true },
    take: BATCH,
  });
  let done = 0;
  for (const { id } of due) {
    try {
      if (await expireBooking(id, now)) done++;
    } catch (err) {
      logger.warn({ err, bookingId: id }, 'expiry skipped');
    }
  }
  return done;
}

/** Accepts that stopped half way (crash, lost connection): finish them if the card was captured, free them if not. */
export async function runAcceptRecovery(now = new Date()): Promise<number> {
  const stale = await prisma.booking.findMany({
    where: { status: 'REQUESTED', acceptClaimedAt: { lte: new Date(now.getTime() - ACCEPT_CLAIM_STALE_MS) } },
    select: { id: true },
    take: BATCH,
  });
  let done = 0;
  for (const { id } of stale) {
    try {
      if ((await recoverClaim(id, now)) !== 'BUSY') done++;
    } catch (err) {
      logger.error({ err, bookingId: id }, 'accept recovery failed, will retry');
    }
  }
  return done;
}

/** Groups already won with requests still open (the close step failed): move them to TAKEN. */
export async function runTakenCleanup(now = new Date()): Promise<number> {
  const won = await prisma.bookingGroup.findMany({
    where: { wonBookingId: { not: null }, closedAt: null },
    select: { id: true },
    take: BATCH,
  });
  let done = 0;
  for (const { id } of won) {
    try {
      done += await closeSiblings(id, now);
    } catch (err) {
      logger.error({ err, groupId: id }, 'taken cleanup failed, will retry');
    }
  }
  return done;
}

/** Closed requests whose card hold is still there because the release call failed. */
export async function runVoidRetries(now = new Date()): Promise<number> {
  const due = await prisma.booking.findMany({ where: { voidPending: true }, select: { id: true }, take: BATCH });
  let done = 0;
  for (const { id } of due) {
    try {
      if (await retryVoid(id, now)) done++;
    } catch (err) {
      logger.error({ err, bookingId: id }, 'hold release retry failed');
    }
  }
  return done;
}

/**
 * No client action for AUTO_RELEASE_HOURS after the latest delivery → RELEASED (BOOK-08).
 * A booking waiting for a new version (CHANGES_REQUESTED) is never released here.
 */
export async function runAutoRelease(now = new Date()): Promise<number> {
  const hours = await rule('AUTO_RELEASE_HOURS');
  const cutoff = new Date(now.getTime() - hours * 3_600_000);
  const due = await prisma.booking.findMany({
    where: { status: 'DELIVERED', deliveredAt: { lte: cutoff } },
    select: { id: true },
    take: BATCH,
  });
  let done = 0;
  for (const { id } of due) {
    try {
      await releaseBooking(id, null, { deliveredBy: cutoff });
      done++;
    } catch (err) {
      logger.warn({ err, bookingId: id }, 'auto-release skipped');
    }
  }
  return done;
}

/**
 * SYS-05: remind the client once, AUTO_RELEASE_REMINDER_HOURS before auto-release, that payment
 * is about to release. One WebhookEvent row per booking makes a re-run (or a second instance) a no-op.
 */
export async function runAutoReleaseReminders(now = new Date()): Promise<number> {
  const releaseAfter = await rule('AUTO_RELEASE_HOURS');
  const remindBefore = Math.min(await rule('AUTO_RELEASE_REMINDER_HOURS'), releaseAfter);
  const from = new Date(now.getTime() - (releaseAfter - remindBefore) * 3_600_000); // reminder is due
  const releaseCutoff = new Date(now.getTime() - releaseAfter * 3_600_000); // already due for release: no reminder
  const due = await prisma.booking.findMany({
    where: { status: 'DELIVERED', deliveredAt: { lte: from, gt: releaseCutoff } },
    select: { id: true, clientId: true, deliveredAt: true, changeRounds: true },
    take: BATCH,
  });
  let done = 0;
  for (const b of due) {
    try {
      // Once per delivery: a new version after a change request gets its own reminder.
      const key = b.changeRounds > 0 ? `auto_release_reminder:${b.id}:${b.changeRounds + 1}` : `auto_release_reminder:${b.id}`;
      const out = await onceForEvent('job', key, () =>
        notify(
          b.clientId,
          'payment.auto_release_reminder',
          { bookingId: b.id, releasesAt: new Date((b.deliveredAt as Date).getTime() + releaseAfter * 3_600_000).toISOString() },
          {
            title: 'Payment releases soon',
            body: 'Payment will release to your creator automatically soon. Approve it now, or ask for a change or report a problem before then.',
          },
        ),
      );
      if (!out.duplicate) done++;
    } catch (err) {
      logger.warn({ err, bookingId: b.id }, 'auto-release reminder skipped');
    }
  }
  return done;
}

const DAY = 86_400_000;

/**
 * Delivery due date reminders, once per due date (a new date after more time gets its own):
 * the creator DELIVERY_DUE_REMINDER_HOURS before it, and both sides when it passes with nothing delivered.
 */
export async function runDeliveryReminders(now = new Date()): Promise<number> {
  const [hours, graceDays] = await Promise.all([rule('DELIVERY_DUE_REMINDER_HOURS'), rule('DELIVERY_REFUND_GRACE_DAYS')]);
  const soon = new Date(now.getTime() + hours * 3_600_000);
  const due = await prisma.booking.findMany({
    // Only dates that passed within the last day: older ones were told already, and the window stays small.
    where: { status: { in: AWAITING_DELIVERY }, deliveryDueAt: { lte: soon, gt: new Date(now.getTime() - DAY) } },
    select: { id: true, clientId: true, creatorId: true, deliveryDueAt: true },
    take: BATCH * 10,
  });
  let done = 0;
  for (const b of due) {
    try {
      const dueAt = b.deliveryDueAt as Date;
      const overdue = dueAt.getTime() <= now.getTime();
      const creator = await prisma.creatorProfile.findUnique({ where: { id: b.creatorId } });
      if (!creator) continue;
      const stamp = dueAt.getTime();
      const p = { bookingId: b.id, deliveryDueAt: dueAt.toISOString() };
      const out = await onceForEvent('job', `${overdue ? 'delivery_overdue' : 'delivery_due_reminder'}:${b.id}:${stamp}`, async () => {
        if (!overdue) {
          await notify(creator.userId, 'booking.delivery_due_soon', p, { title: 'Delivery due soon', body: 'Your delivery is due soon. Deliver in the booking, or ask your client for more time.' });
          return;
        }
        const autoRefundAt = new Date(stamp + graceDays * DAY).toISOString();
        await notify(b.clientId, 'booking.delivery_overdue', { ...p, autoRefundAt }, {
          title: 'Your delivery is late',
          body: 'Your creator has not delivered yet. You can get a full refund or give more time in the booking.',
        });
        await notify(creator.userId, 'booking.delivery_overdue', { ...p, autoRefundAt }, {
          title: 'Your delivery is late',
          body: 'The due date has passed. Deliver now: your client can get a full refund at any time.',
        });
      });
      if (!out.duplicate) done++;
    } catch (err) {
      logger.warn({ err, bookingId: b.id }, 'delivery reminder skipped');
    }
  }
  return done;
}

/** Nothing delivered and no client action for DELIVERY_REFUND_GRACE_DAYS after the due date → full refund. */
export async function runNoDeliveryRefunds(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - (await rule('DELIVERY_REFUND_GRACE_DAYS')) * DAY);
  const due = await prisma.booking.findMany({
    where: { status: { in: AWAITING_DELIVERY }, deliveryDueAt: { lte: cutoff } },
    select: { id: true },
    take: BATCH,
  });
  let done = 0;
  for (const { id } of due) {
    try {
      const out = await refundUndelivered(id, { auto: true, now });
      if (!out.alreadyRefunded) done++;
    } catch (err) {
      logger.warn({ err, bookingId: id }, 'no-delivery refund skipped');
    }
  }
  return done;
}

/**
 * Stripe transfer group for a due TRANSFER line, or null when it must wait (disputed or charged back).
 * Paid meetup and workshop seats have no booking; their group comes from the ledger key.
 */
async function payoutGroup(entry: { bookingId: string | null; idempotencyKey: string | null }): Promise<string | null> {
  if (!entry.bookingId) {
    const seat = seatTransferInfo(entry.idempotencyKey);
    if (!seat) return null;
    const chargeback = await prisma.ledgerEntry.findFirst({ where: { idempotencyKey: seat.chargebackKey } });
    return chargeback ? null : seat.transferGroup;
  }
  const booking = await prisma.booking.findUnique({ where: { id: entry.bookingId } });
  if (!booking || booking.status === 'DISPUTED') return null;
  const chargeback = await prisma.ledgerEntry.findFirst({ where: { bookingId: booking.id, kind: 'CHARGEBACK' } });
  return chargeback ? null : booking.id;
}

/** Scheduled creator transfers that are due → Stripe transfer. Disputed or charged-back bookings wait. */
export async function runPayouts(now = new Date()): Promise<number> {
  const due = await prisma.ledgerEntry.findMany({
    where: { kind: 'TRANSFER', status: LEDGER_STATUS.scheduled, scheduledFor: { lte: now } },
    take: BATCH,
  });
  const provider = getPaymentProvider();
  let done = 0;
  for (const entry of due) {
    if (!entry.userId) continue;
    const group = await payoutGroup(entry);
    if (!group) continue;
    const creator = await prisma.creatorProfile.findUnique({ where: { userId: entry.userId } });
    if (!creator?.payoutAccountRef || !creator.payoutReady) continue;

    // Claim the line so a parallel run cannot pay it twice.
    const claimed = await prisma.ledgerEntry.updateMany({
      where: { id: entry.id, status: LEDGER_STATUS.scheduled },
      data: { status: LEDGER_STATUS.processing },
    });
    if (claimed.count !== 1) continue;
    try {
      const t = await provider.transfer({
        destination: creator.payoutAccountRef,
        amountCents: entry.amountCents,
        currency: entry.currency,
        transferGroup: group,
        idempotencyKey: `transfer:${entry.id}`,
      });
      await prisma.ledgerEntry.update({ where: { id: entry.id }, data: { status: LEDGER_STATUS.done, providerRef: t.id } });
      done++;
      const ref = entry.bookingId ? { bookingId: entry.bookingId } : { transferGroup: group };
      tell(entry.userId, 'payout.sent', { ...ref, amountCents: entry.amountCents }, 'Payout sent', entry.bookingId ? 'A payout for a completed booking is on its way to your account.' : 'A payout for your paid event is on its way to your account.');
    } catch (err) {
      logger.error({ err, ledgerId: entry.id }, 'transfer failed, will retry');
      await prisma.ledgerEntry.update({ where: { id: entry.id }, data: { status: LEDGER_STATUS.scheduled } });
    }
  }
  return done;
}
