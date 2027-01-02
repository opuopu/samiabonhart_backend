import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { removeCreatorFolder } from './studio.files.storage';
import { lockCreator, StudioTx } from './studio.rules';
import { LANDED } from './studioPayment.service';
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
 * Part of deleting an account (AUTH-11). Sent invoices, payments and signed contracts stay for
 * STUDIO_RECORD_KEEP_YEARS, with the names and lines that make them a record but without contact details, notes or
 * a public link. Everything else in Studio goes. runStudioRecordExpiry removes the records later.
 * Files in storage are removed after the transaction, see removeStudioFiles.
 */
export async function wipeStudio(tx: StudioTx, creatorId: string, now: Date): Promise<TMailRequest[]> {
  const mine = { where: { creatorId } };
  const ended = await endRequests(tx, creatorId, now);
  await tx.studioFile.deleteMany(mine);
  // The signing record (names, address it was sent to, time, IP, device) is part of a signed contract.
  await tx.studioContract.deleteMany({ where: { creatorId, status: { not: 'SIGNED' } } });
  await tx.studioContract.updateMany({ ...mine, data: { publicToken: null } });
  await tx.studioEvent.deleteMany(mine);
  await tx.studioProject.deleteMany(mine);

  await tx.studioInvoice.deleteMany({ where: { creatorId, sentAt: null, payments: { none: {} } } });
  // Nobody can pay any more: the public link is gone, and a payment still under way is sent back.
  await tx.studioInvoice.updateMany({ where: { creatorId, status: { in: ['DRAFT', 'SENT', 'PARTIAL'] } }, data: { status: 'VOID', voidedAt: now } });
  await tx.studioInvoice.updateMany({ ...mine, data: { publicToken: null, notes: '' } });
  await tx.$executeRaw`UPDATE "studio_invoices" SET "toSnapshot" = "toSnapshot" - 'clientEmail' WHERE "creatorId" = ${creatorId} AND jsonb_typeof("toSnapshot") = 'object'`;

  await tx.studioBookingRequest.deleteMany({ where: { creatorId, payments: { none: {} } } });
  // Requests with a deposit stay for the payment record. Without money that arrived, the name is not needed.
  await tx.studioBookingRequest.updateMany({ where: { creatorId, payments: { none: { status: { in: [...LANDED] } } } }, data: { name: GONE } });
  await tx.$executeRaw`
    UPDATE "studio_booking_requests" SET "email" = '', "message" = '', "publicToken" = gen_random_uuid()::text || gen_random_uuid()::text
    WHERE "creatorId" = ${creatorId}`;
  await tx.studioPayment.updateMany({
    where: { method: 'MANUAL', OR: [{ invoice: { creatorId } }, { request: { creatorId } }] },
    data: { manualNote: null },
  });

  await tx.studioService.deleteMany({ where: { creatorId, requests: { none: {} } } });
  await tx.studioService.updateMany({ ...mine, data: { active: false } });
  await tx.studioClient.deleteMany({ where: { creatorId, invoices: { none: {} }, contracts: { none: {} } } });
  await tx.studioClient.updateMany({
    ...mine, data: { email: null, phone: null, company: null, notes: '', makoraUserId: null, archivedAt: now, deletedAt: now },
  });
  await tx.studioProfile.deleteMany(mine);
  // Saved with the deletion, so the files are removed also when storage fails now.
  await tx.studioRemoval.createMany({ data: [{ creatorId, createdAt: now }], skipDuplicates: true });
  return ended;
}

/** This person as a client of other creators: their name goes there too. */
export async function forgetStudioClient(tx: StudioTx, userId: string): Promise<void> {
  await tx.studioClient.updateMany({ where: { makoraUserId: userId }, data: { name: 'Deleted user', email: null, phone: null } });
}

/** Empties the Studio folder of a deleted account. What belongs to a signed contract stays. Throws when storage fails. */
export async function emptyStudioFolder(creatorId: string): Promise<void> {
  const creator = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { user: { select: { deletedAt: true } } } });
  if (!creator?.user.deletedAt) throw new Error('The account is not deleted, so its Studio files stay');
  const kept = await prisma.studioContract.findMany({ where: { creatorId }, select: { id: true } });
  await removeCreatorFolder(creatorId, kept.map((c) => c.id));
}

/** Best effort after the account is gone: a storage failure is logged and never thrown. runStudioAccountFiles does it again. */
export async function removeStudioFiles(creatorId: string): Promise<void> {
  try {
    await emptyStudioFolder(creatorId);
  } catch (err) {
    logger.warn({ err, creatorId }, 'account delete: removing Studio files failed');
  }
}
