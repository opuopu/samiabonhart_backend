import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { publicOnline } from '../CreatorProfile/availableNow';

const add = async (userId: string, creatorId: string) => {
  const creator = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { id: true, userId: true } });
  if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
  if (creator.userId === userId) throw new AppError(httpStatus.BAD_REQUEST, 'You cannot favorite yourself');
  return prisma.favorite.upsert({
    where: { userId_creatorId: { userId, creatorId } },
    create: { userId, creatorId },
    update: {},
  });
};

const remove = async (userId: string, creatorId: string) => {
  await prisma.favorite.deleteMany({ where: { userId, creatorId } });
  return { removed: true };
};

const list = async (userId: string) => {
  const rows = await prisma.favorite.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    select: {
      createdAt: true,
      creator: {
        select: {
          id: true, displayName: true, city: true, skills: true, online: true, availableUntil: true, ratingSum: true, ratingCount: true,
          user: { select: { id: true, handle: true, avatarUrl: true, blueCheck: true } },
        },
      },
    },
  });
  return rows.map((r) => ({ ...r, creator: publicOnline(r.creator) }));
};

export const FavoriteService = { add, remove, list };
