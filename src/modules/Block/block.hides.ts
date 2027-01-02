import { prisma } from '../../lib/prisma';
import { FINAL_STATUSES } from '../Booking/booking.constant';

/** True when one of the two blocked the other. Nothing new may start between them: callers answer as for an unknown person. */
export async function isBlockedEitherWay(a: string, b: string): Promise<boolean> {
  const row = await prisma.block.findFirst({
    where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] },
    select: { blockerId: true },
  });
  return row !== null;
}

/**
 * True when one of the two blocked the other, so neither finds the other's pages: callers answer as for an unknown person.
 * While an accepted booking between them is open they still see each other. A request alone does not count, or a blocked
 * person could send one to get back in.
 */
export async function hiddenByBlock(viewerId: string, otherId: string): Promise<boolean> {
  if (viewerId === otherId) return false;
  if (!(await isBlockedEitherWay(viewerId, otherId))) return false;
  const open = await prisma.booking.count({
    where: {
      acceptedAt: { not: null },
      status: { notIn: FINAL_STATUSES },
      OR: [{ clientId: viewerId, creator: { userId: otherId } }, { clientId: otherId, creator: { userId: viewerId } }],
    },
  });
  return open === 0;
}
