import httpStatus from 'http-status';
import type { StudioService as TService } from '../../../generated/prisma/client';
import { codedError } from '../../errors/AppError';
import type { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { lockCreator, notFound } from './studio.rules';
import { TServiceCreate, TServiceUpdate } from './studio.validation';

export const STUDIO_SERVICES_MAX = 30;

const toRow = (s: TService) => ({ id: s.id, name: s.name, durationMin: s.durationMin, priceCents: s.priceCents, depositPct: s.depositPct, active: s.active });

async function findOwn(creatorId: string, id: string) {
  const row = await prisma.studioService.findFirst({ where: { id, creatorId } });
  if (!row) throw notFound('Service');
  return row;
}

async function list(creatorId: string, page: Page) {
  const where = { creatorId };
  const [rows, total] = await Promise.all([
    prisma.studioService.findMany({ where, orderBy: [{ sort: 'asc' }, { createdAt: 'asc' }], skip: page.skip, take: page.limit }),
    prisma.studioService.count({ where }),
  ]);
  return { rows: rows.map(toRow), total };
}

const create = (creatorId: string, input: TServiceCreate) =>
  prisma.$transaction(async (tx) => {
    await lockCreator(tx, creatorId, 'services');
    const now = await tx.studioService.aggregate({ where: { creatorId }, _count: { _all: true }, _max: { sort: true } });
    if (now._count._all >= STUDIO_SERVICES_MAX) {
      throw codedError(httpStatus.CONFLICT, `You can have up to ${STUDIO_SERVICES_MAX} services.`, 'STUDIO_SERVICE_LIMIT');
    }
    return toRow(await tx.studioService.create({ data: { creatorId, sort: (now._max.sort ?? -1) + 1, ...input } }));
  });

async function update(creatorId: string, id: string, input: TServiceUpdate) {
  await findOwn(creatorId, id);
  return toRow(await prisma.studioService.update({ where: { id }, data: input }));
}

/** A service someone already asked for is only turned off: their request still points at it. */
async function remove(creatorId: string, id: string) {
  await findOwn(creatorId, id);
  const gone = await prisma.studioService.deleteMany({ where: { id, creatorId, requests: { none: {} } } });
  if (!gone.count) await prisma.studioService.update({ where: { id }, data: { active: false } });
  return { id, deleted: gone.count > 0 };
}

export const StudioServiceService = { list, create, update, remove };
