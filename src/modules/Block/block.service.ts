import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';

export const BlockService = {
  list: (blockerId: string) =>
    prisma.block.findMany({
      where: { blockerId },
      orderBy: { createdAt: 'desc' },
      include: { blocked: { select: { id: true, handle: true, displayName: true, avatarUrl: true } } },
    }),

  async block(blockerId: string, blockedId: string) {
    if (blockerId === blockedId) throw new AppError(httpStatus.BAD_REQUEST, 'You cannot block yourself');
    const target = await prisma.user.findUnique({ where: { id: blockedId }, select: { id: true } });
    if (!target) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
    return prisma.block.upsert({
      where: { blockerId_blockedId: { blockerId, blockedId } },
      create: { blockerId, blockedId },
      update: {},
    });
  },

  async unblock(blockerId: string, blockedId: string) {
    await prisma.block.deleteMany({ where: { blockerId, blockedId } });
    return { unblocked: true };
  },

  /** True if either side blocked the other (use before sending messages / showing profiles). */
  async isBlockedEitherWay(a: string, b: string): Promise<boolean> {
    const n = await prisma.block.count({
      where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] },
    });
    return n > 0;
  },
};
