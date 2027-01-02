import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { isPlus } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { hiddenByBlock } from '../Block/block.hides';
import { isLive } from '../CreatorProfile/creatorLive';
import { getOwnCreator } from '../CreatorProfile/creatorProfile.service';
import { isOwnMediaUrl } from '../Upload/upload.service';
import { moderateUploads, visibleOnly } from '../Moderation/moderation.service';

const add = async (userId: string, input: { mediaUrl: string; kind: 'IMAGE' | 'VIDEO' | 'PDF' }) => {
  const creator = await getOwnCreator(userId);
  if (!isOwnMediaUrl(userId, input.mediaUrl)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Media must be uploaded through Makora first');
  }
  // The kind decides how the app opens the file, so it must match the file we signed.
  if ((input.kind === 'PDF') !== /^[^?#]+\.pdf$/.test(input.mediaUrl)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The file type does not match');
  }
  const count = await prisma.portfolioItem.count({ where: { creatorId: creator.id } });
  if (!(await isPlus(userId))) {
    const limit = await getBusinessRule<number>('FREE_PORTFOLIO_LIMIT');
    if (count >= limit) {
      throw new AppError(httpStatus.FORBIDDEN, `Free profiles can show ${limit} items. Get Makora Plus to add more.`);
    }
  }
  const item = await prisma.portfolioItem.create({ data: { ...input, creatorId: creator.id, sort: count } });
  moderateUploads(userId, [item.mediaUrl], 'portfolio');
  return item;
};

const getOwned = async (userId: string, itemId: string) => {
  const creator = await getOwnCreator(userId);
  const item = await prisma.portfolioItem.findUnique({ where: { id: itemId } });
  if (!item) throw new AppError(httpStatus.NOT_FOUND, 'Item not found');
  if (item.creatorId !== creator.id) throw new AppError(httpStatus.FORBIDDEN, 'This is not your item');
  return item;
};

const updateSort = async (userId: string, itemId: string, sort: number) => {
  await getOwned(userId, itemId);
  return prisma.portfolioItem.update({ where: { id: itemId }, data: { sort } });
};

const remove = async (userId: string, itemId: string) => {
  await getOwned(userId, itemId);
  await prisma.portfolioItem.delete({ where: { id: itemId } });
  return { removed: true };
};

const listAll = (creatorId: string) =>
  prisma.portfolioItem.findMany({ where: { creatorId }, orderBy: [{ sort: 'asc' }, { createdAt: 'asc' }] });

/**
 * Public list: flagged or removed media is hidden until an admin approves it (SAFE-04).
 * Only what is needed to show the files. Creators without Plus show only the first FREE_PORTFOLIO_LIMIT items (by order); the rest are kept, not deleted.
 */
const listForCreator = async (viewerId: string, creatorId: string) => {
  const creator = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { userId: true, status: true, idStatus: true, payoutReady: true, marketOpen: true } });
  if (!creator || (await hiddenByBlock(viewerId, creator.userId))) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
  if (creator.userId !== viewerId && !isLive(creator)) return [];
  const items = (await visibleOnly(await listAll(creatorId), (i) => i.mediaUrl)).map(({ id, mediaUrl, kind }) => ({ id, mediaUrl, kind }));
  if (await isPlus(creator.userId)) return items;
  return items.slice(0, await getBusinessRule<number>('FREE_PORTFOLIO_LIMIT'));
};

/** The owner still sees everything they uploaded. */
const listMine = async (userId: string) => listAll((await getOwnCreator(userId)).id);

export const PortfolioService = { add, updateSort, remove, listForCreator, listMine };
