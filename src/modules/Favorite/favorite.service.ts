import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { isBlockedEitherWay } from '../Block/block.hides';
import { isLive, LIVE_WHERE } from '../CreatorProfile/creatorLive';
import { publicOnline } from '../CreatorProfile/availableNow';
import { haversineMi, roundMi } from '../Discovery/discovery.service';
import { MILES_TO_METERS } from '../Discovery/discovery.constant';

const add = async (userId: string, creatorId: string) => {
  const creator = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { id: true, userId: true, status: true, idStatus: true, payoutReady: true, marketOpen: true } });
  if (!creator || (creator.userId !== userId && !isLive(creator))) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
  if (creator.userId === userId) throw new AppError(httpStatus.BAD_REQUEST, 'You cannot favorite yourself');
  if (await isBlockedEitherWay(userId, creator.userId)) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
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

/** Whole miles between two rounded points, the same as in search. Null when either side has no point. */
const milesBetween = (a: { lat: number | null; lng: number | null } | null, b: { lat: number | null; lng: number | null }) =>
  a?.lat == null || a.lng == null || b.lat == null || b.lng == null ? null : roundMi(haversineMi(a.lat, a.lng, b.lat, b.lng) * MILES_TO_METERS);

/** Saved creators to show: live ones, without anyone blocked by this person or who blocked them. */
export const savedWhere = (userId: string) => ({
  userId,
  creator: { ...LIVE_WHERE, user: { blocksMade: { none: { blockedId: userId } }, blocksReceived: { none: { blockerId: userId } } } },
});

const list = async (userId: string) => {
  const me = await prisma.user.findUnique({ where: { id: userId }, select: { lat: true, lng: true } });
  const rows = await prisma.favorite.findMany({
    // A saved creator who is not live comes back by itself when they are again.
    where: savedWhere(userId),
    orderBy: { createdAt: 'desc' },
    select: {
      createdAt: true,
      creator: {
        select: {
          id: true, displayName: true, city: true, skills: true, online: true, availableUntil: true, ratingSum: true, ratingCount: true,
          user: { select: { id: true, handle: true, avatarUrl: true, blueCheck: true, lat: true, lng: true, mapVisibility: true } },
        },
      },
    },
  });
  // The creator's point is only used for the distance and never leaves the server; a creator who hides their area gets none.
  return rows.map(({ creator: { user: { lat, lng, mapVisibility, ...user }, ...creator }, ...r }) => ({
    ...r,
    creator: { ...publicOnline({ ...creator, user }), distanceMi: mapVisibility === 'EVERYONE' ? milesBetween(me, { lat, lng }) : null },
  }));
};

export const FavoriteService = { add, remove, list };
