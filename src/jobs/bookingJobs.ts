import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { LEDGER_STATUS } from '../modules/Booking/booking.constant';
import { rule } from '../modules/Booking/booking.rules';
import { expireBooking, releaseBooking } from '../modules/Booking/booking.service';
import { getPaymentProvider } from '../modules/Payment/payment.provider';

// Every job is safe to run twice: status changes are guarded by the current status,
// ledger lines by idempotency keys, and transfers by a claim plus a Stripe idempotency key.

const BATCH = 100;

/** Requests with no answer in time → EXPIRED, full refund (BOOK-04). */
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

/** Delivered with no issue for AUTO_RELEASE_HOURS → RELEASED (BOOK-08). */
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
      await releaseBooking(id, null);
      done++;
    } catch (err) {
      logger.warn({ err, bookingId: id }, 'auto-release skipped');
    }
  }
  return done;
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
    if (!entry.bookingId || !entry.userId) continue;
    const booking = await prisma.booking.findUnique({ where: { id: entry.bookingId } });
    if (!booking || booking.status === 'DISPUTED') continue;
    const chargeback = await prisma.ledgerEntry.findFirst({ where: { bookingId: booking.id, kind: 'CHARGEBACK' } });
    if (chargeback) continue;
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
        transferGroup: booking.id,
        idempotencyKey: `transfer:${entry.id}`,
      });
      await prisma.ledgerEntry.update({ where: { id: entry.id }, data: { status: LEDGER_STATUS.done, providerRef: t.id } });
      done++;
    } catch (err) {
      logger.error({ err, ledgerId: entry.id }, 'transfer failed, will retry');
      await prisma.ledgerEntry.update({ where: { id: entry.id }, data: { status: LEDGER_STATUS.scheduled } });
    }
  }
  return done;
}
