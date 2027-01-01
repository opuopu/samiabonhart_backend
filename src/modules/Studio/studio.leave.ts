import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { ACTIVE_SUB_STATUSES } from '../Plus/plus.constant';
import { lockCreator, StudioTx } from './studio.rules';
import { declineRequest } from './studioBooking.service';

// What leaving Makora does to Studio. Everything stays readable, and what was sent can still be paid and signed.

/** For the list of losses: a store plan that only the creator can cancel, and invoices clients can still pay. */
export async function studioLeaveInfo(db: StudioTx | typeof prisma, creatorId: string, userId: string, now: Date) {
  const plan = await db.subscription.findFirst({
    where: {
      userId, tier: 'STUDIO', store: { in: ['APPLE', 'GOOGLE'] }, status: { in: [...ACTIVE_SUB_STATUSES] },
      OR: [{ periodEnd: null }, { periodEnd: { gt: now } }],
    },
    select: { id: true },
  });
  return { active: !!plan, openInvoices: await db.studioInvoice.count({ where: { creatorId, status: { in: ['SENT', 'PARTIAL'] } } }) };
}

/** Part of leaving. A request that is being saved right now finishes first, then no new one can come in. */
export async function closeBookingLink(tx: StudioTx, creatorId: string): Promise<void> {
  await lockCreator(tx, creatorId, 'times');
  await tx.studioProfile.updateMany({ where: { creatorId }, data: { bookingLinkOn: false } });
}

/**
 * After leaving: every open request is declined, with the email and the deposit back. What fails here ends by
 * itself when its time to answer is over, and then the job sends the deposit back.
 */
export async function endOpenRequests(creatorId: string, now = new Date()): Promise<void> {
  // Nobody paid yet: the expiry job closes the checkout, and money that still lands goes back.
  await prisma.studioBookingRequest.updateMany({ where: { creatorId, status: 'AWAITING_DEPOSIT', expiresAt: { gt: now } }, data: { expiresAt: now } });
  const open = await prisma.studioBookingRequest.findMany({ where: { creatorId, status: 'PENDING', expiresAt: { gt: now } }, select: { id: true } });
  for (const { id } of open) {
    await declineRequest(creatorId, id).catch((err) => logger.error({ err, requestId: id }, 'open request not declined after leaving'));
  }
}
