import { Prisma } from '../../../generated/prisma/client';
import { logger } from '../../lib/logger';
import { removeCreatorFolder } from './studio.files.storage';
import type { StudioTx } from './studio.rules';

const GONE = 'Deleted client';

/**
 * Part of deleting an account (AUTH-11). Invoices that were sent and their payments stay as money records,
 * without any detail about the client or the creator. Everything else in Studio goes.
 * Files in storage are removed after the transaction, see removeStudioFiles.
 */
export async function wipeStudio(tx: StudioTx, creatorId: string, now: Date): Promise<void> {
  const mine = { where: { creatorId } };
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
  // Requests with a deposit stay for the payment record. Open ones end now.
  await tx.studioBookingRequest.updateMany({ where: { creatorId, status: { in: ['AWAITING_DEPOSIT', 'PENDING'] } }, data: { expiresAt: now } });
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
