import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';

const SELECT = {
  id: true, title: true, startsAt: true, durationMin: true, priceCents: true, seats: true, placeText: true, learn: true,
  host: { select: { id: true, displayName: true, handle: true, avatarUrl: true } },
} as const;

export const listWorkshops = (now = new Date()) =>
  prisma.workshop.findMany({ where: { startsAt: { gt: now } }, orderBy: { startsAt: 'asc' }, take: 100, select: SELECT });

export async function getWorkshop(id: string) {
  const w = await prisma.workshop.findUnique({ where: { id }, select: SELECT });
  if (!w) throw new AppError(httpStatus.NOT_FOUND, 'Workshop not found');
  return w;
}

export const WorkshopService = { listWorkshops, getWorkshop };
