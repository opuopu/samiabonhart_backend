import { Prisma } from '../../../generated/prisma/client';
import { logger } from '../../lib/logger';
import { removeCreatorFolder } from './studio.files.storage';
import { lockCreator, StudioTx } from './studio.rules';
import { mailVisitor, TMailRequest } from './studioBooking.notice';

const GONE = 'Deleted client';

/**
 * Everybody who waits for an answer or has a confirmed time ahead: their booking ends with the account.
 * Read before the addresses are wiped. Deposits go back through the job (studioBookingJobs).
 */
async function endRequests(tx: StudioTx, creatorId: string, now: Date): Promise<TMailRequest[]> {
  // Same order as a payment that lands now: first the rows, then the times. After this no new request can come in.
  await tx.$queryRaw`SELECT 1 AS "ok" FROM "studio_booking_requests" WHERE "creatorId" = ${creatorId} AND "status" IN ('AWAITING_DEPOSIT', 'PENDING', 'ACCEPTED') ORDER BY "id" FOR UPDATE`;
  await lockCreator(tx, creatorId, 'times');
  await tx.studioProfile.updateMany({ where: { creatorId }, data: { bookingLinkOn: false } });
  const open = await tx.studioBookingRequest.findMany({
    where: { creatorId, OR: [{ status: 'PENDING', expiresAt: { gt: now } }, { status: 'ACCEPTED', startsAt: { gt: now } }] },
    include: { payments: true, creator: { select: { displayName: true, studio: { select: { businessName: true, timeZone: true } } } } },
  });
  await tx.studioBookingRequest.updateMany({ where: { creatorId, status: 'ACCEPTED', startsAt: { gt: now } }, data: { status: 'DECLINED', decidedAt: now } });
  // Ended now, and closed by the expiry job, which also closes an open checkout.
  await tx.studioBookingRequest.updateMany({ where: { creatorId, status: { in: ['AWAITING_DEPOSIT', 'PENDING'] } }, data: { expiresAt: now } });
  return open.map((r) => ({
    email: r.email, serviceName: r.serviceName, startsAt: r.startsAt, timeZone: r.creator.studio?.timeZone ?? 'America/New_York',
    business: r.creator.studio?.businessName || r.creator.displayName, statusUrl: null,
    depositCents: r.payments.filter((p) => p.status === 'SUCCEEDED' || p.status === 'PARTIALLY_REFUNDED').reduce((n, p) => n + p.amountCents - p.refundedCents, 0),
  }));
}

/** Tell them after the account is gone. Best effort. */
export async function mailEndedRequests(list: TMailRequest[]): Promise<void> {
  for (const r of list) await mailVisitor('CANCELLED', r);
}

/**
 * Part of deleting an account (AUTH-11). Invoices that were sent and their payments stay as money records,
 * without any detail about the client or the creator. Everything else in Studio goes.
 * Files in storage are removed after the transaction, see removeStudioFiles.
 */
export async function wipeStudio(tx: StudioTx, creatorId: string, now: Date): Promise<TMailRequest[]> {
  const mine = { where: { creatorId } };
  const ended = await endRequests(tx, creatorId, now);
  await tx.studioFile.deleteMany(mine);
  await tx.studioContract.deleteMany(mine);
  await tx.studioEvent.deleteMany(mine);
  await tx.studioProject.deleteMany(mine);

  await tx.studioInvoice.deleteMany({ where: { creatorId, sentAt: null, payments: { none: {} } } });
  await tx.studioInvoiceLine.updateMany({ where: { invoice: { creatorId } }, data: { description: 'Item' } });
  // Nobody can pay any more: the public link is gone, and a payment still under way is sent back.
  await tx.studioInvoice.updateMany({ where: { creatorId, status: { in: ['DRAFT', 'SENT', 'PARTIAL'] } }, data: { status: 'VOID', voidedAt: now } });
  await tx.studioInvoice.updateMany({ ...mine, data: { publicToken: null, notes: '', fromSnapshot: Prisma.DbNull, toSnapshot: Prisma.DbNull } });

  await tx.studioBookingRequest.deleteMany({ where: { creatorId, payments: { none: {} } } });
  // Requests with a deposit stay for the payment record.
  await tx.$executeRaw`
    UPDATE "studio_booking_requests" SET "name" = ${GONE}, "email" = '', "message" = '', "publicToken" = gen_random_uuid()::text || gen_random_uuid()::text
    WHERE "creatorId" = ${creatorId}`;
  await tx.studioPayment.updateMany({
    where: { method: 'MANUAL', OR: [{ invoice: { creatorId } }, { request: { creatorId } }] },
    data: { manualNote: null },
  });

  await tx.studioService.deleteMany({ where: { creatorId, requests: { none: {} } } });
  await tx.studioService.updateMany({ ...mine, data: { active: false } });
  await tx.studioClient.deleteMany({ where: { creatorId, invoices: { none: {} } } });
  await tx.studioClient.updateMany({
    ...mine, data: { name: GONE, email: null, phone: null, company: null, notes: '', makoraUserId: null, archivedAt: now },
  });
  await tx.studioProfile.deleteMany(mine);
  return ended;
}

/** This person as a client of other creators: their name goes there too. */
export async function forgetStudioClient(tx: StudioTx, userId: string): Promise<void> {
  await tx.studioClient.updateMany({ where: { makoraUserId: userId }, data: { name: 'Deleted user', email: null, phone: null } });
}

/** Best effort after the account is gone: a storage failure is logged and never thrown. */
export async function removeStudioFiles(creatorId: string): Promise<void> {
  try {
    await removeCreatorFolder(creatorId);
  } catch (err) {
    logger.warn({ err, creatorId }, 'account delete: removing Studio files failed');
  }
}
