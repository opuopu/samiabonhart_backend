import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { isPlus } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { getOwnCreator } from '../CreatorProfile/creatorProfile.service';
import { isOwnMediaUrl } from '../Upload/upload.service';

const add = async (userId: string, input: { mediaUrl: string; kind: 'IMAGE' | 'VIDEO' }) => {
  const creator = await getOwnCreator(userId);
  if (!isOwnMediaUrl(userId, input.mediaUrl)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Media must be uploaded through Makora first');
  }
  const count = await prisma.portfolioItem.count({ where: { creatorId: creator.id } });
  if (!(await isPlus(userId))) {
    const limit = await getBusinessRule<number>('FREE_PORTFOLIO_LIMIT');
    if (count >= limit) {
      throw new AppError(httpStatus.FORBIDDEN, `Free profiles can show ${limit} items. Get Makora Plus to add more.`);
    }
  }
  return prisma.portfolioItem.create({ data: { ...input, creatorId: creator.id, sort: count } });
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

const listForCreator = (creatorId: string) =>
  prisma.portfolioItem.findMany({ where: { creatorId }, orderBy: [{ sort: 'asc' }, { createdAt: 'asc' }] });

const listMine = async (userId: string) => listForCreator((await getOwnCreator(userId)).id);

export const PortfolioService = { add, updateSort, remove, listForCreator, listMine };
