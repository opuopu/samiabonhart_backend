import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { mailRequest } from '../modules/Studio/studioBooking.notice';
import { returnDeposit } from '../modules/Studio/studioBooking.service';
import { OPEN_REQUEST } from '../modules/Studio/studioBooking.times';
import { CLOSED_DEPOSIT, closeCheckouts, refundClosedDeposit, withTarget } from '../modules/Studio/studioPayment.service';

const BATCH = 100;

/** Requests nobody answered in time, and times kept for a deposit that was not paid. Runs also while Studio is switched off. */
export async function runStudioRequestExpiry(now: Date = new Date()): Promise<number> {
  const over = { status: { in: OPEN_REQUEST }, expiresAt: { lte: now } };
  const rows = await prisma.studioBookingRequest.findMany({ where: over, select: { id: true }, orderBy: { expiresAt: 'asc' }, take: BATCH });
  let n = 0;
  for (const { id } of rows) {
    try {
      const was = await withTarget<string | null>({ requestId: id }, async (tx, news) => {
        // Nobody can pay from here on. A deposit paid just in time turns up now and gives the request a new end.
        await closeCheckouts(tx, { requestId: id }, news);
        const r = await tx.studioBookingRequest.findFirst({ where: { id, ...over }, select: { status: true } });
        if (!r) return null;
        await tx.studioBookingRequest.update({ where: { id }, data: { status: 'EXPIRED', decidedAt: now } });
        return r.status;
      });
      if (!was) continue;
      n++;
      // Somebody who left without paying gets no email.
      if (was === 'PENDING') await mailRequest(id, 'EXPIRED', await returnDeposit(id));
    } catch (err) {
      logger.warn({ err, requestId: id }, 'Studio request expiry step failed');
    }
  }
  return n;
}

/** Deposits that must go back and are not back yet: Stripe failed, or the creator deleted the account. */
export async function runStudioDepositRefunds(): Promise<number> {
  const rows = await prisma.studioPayment.findMany({ where: CLOSED_DEPOSIT, select: { id: true }, orderBy: { updatedAt: 'asc' }, take: 50 });
  let n = 0;
  for (const { id } of rows) {
    try {
      if (await refundClosedDeposit(id)) n++;
      continue;
    } catch (err) {
      logger.error({ err, paymentId: id }, 'deposit refund failed, trying again later');
    }
    // To the end of the line, so a few that keep failing do not hold up the others.
    await prisma.studioPayment.updateMany({ where: { id }, data: { updatedAt: new Date() } });
  }
  return n;
}
