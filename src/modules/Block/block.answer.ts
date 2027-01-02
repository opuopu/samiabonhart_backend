import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';

export const YOU_BLOCKED = 'YOU_BLOCKED';

/** The answer for a viewer who blocked this person themselves, with the name and id to unblock. Null when they did not. */
export async function youBlocked(viewerId: string, otherId: string): Promise<AppError | null> {
  if (viewerId === otherId) return null;
  const mine = await prisma.block.findFirst({ where: { blockerId: viewerId, blockedId: otherId }, select: { blockerId: true } });
  if (mine?.blockerId !== viewerId) return null;
  const other = await prisma.user.findUnique({
    where: { id: otherId },
    select: { displayName: true, handle: true, deletedAt: true, creator: { select: { displayName: true } } },
  });
  if (!other || other.deletedAt) return null;
  const name = other.creator?.displayName || other.displayName || other.handle;
  return codedError(httpStatus.FORBIDDEN, `You blocked ${name}`, YOU_BLOCKED, { userId: otherId, name });
}

/** What to answer when one of the two blocked the other: clear to the one who did it, `unknown` to everyone else, so a block is never given away. */
export const blockedAnswer = async (viewerId: string, otherId: string, unknown: string): Promise<AppError> =>
  (await youBlocked(viewerId, otherId)) ?? new AppError(httpStatus.NOT_FOUND, unknown);
