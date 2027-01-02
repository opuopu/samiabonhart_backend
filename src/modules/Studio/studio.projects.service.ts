import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import { codedError } from '../../errors/AppError';
import type { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { ownClient, ownProject } from './studio.rules';
import { fromDateOnly, toDateOnly } from './studio.time';
import { TProjectCreate, TProjectUpdate } from './studio.validation';
import { COUNTED } from './studioPayment.service';

const INCLUDE = { client: { select: { name: true } } } satisfies Prisma.StudioProjectInclude;
type TProject = Prisma.StudioProjectGetPayload<{ include: typeof INCLUDE }>;

/** What clients paid on the project's invoices, refunds taken off. */
async function paidByProject(creatorId: string, ids: string[]): Promise<Map<string | null, number>> {
  const payments = await prisma.studioPayment.findMany({
    where: { invoice: { creatorId, projectId: { in: ids } }, ...COUNTED },
    select: { amountCents: true, refundedCents: true, invoice: { select: { projectId: true } } },
  });
  const out = new Map<string | null, number>();
  for (const p of payments) {
    const key = p.invoice?.projectId ?? null;
    out.set(key, (out.get(key) ?? 0) + p.amountCents - p.refundedCents);
  }
  return out;
}

async function toRows(creatorId: string, projects: TProject[]) {
  if (!projects.length) return [];
  const paid = await paidByProject(creatorId, projects.map((p) => p.id));
  return projects.map((p) => ({
    id: p.id,
    clientId: p.clientId,
    clientName: p.client.name,
    name: p.name,
    status: p.status,
    dueDate: toDateOnly(p.dueDate),
    priceCents: p.priceCents,
    notes: p.notes,
    paidCents: paid.get(p.id) ?? 0,
  }));
}

const toRow = async (p: TProject) => (await toRows(p.creatorId, [p]))[0];

async function list(creatorId: string, page: Page, filter: Pick<Prisma.StudioProjectWhereInput, 'clientId' | 'status'>) {
  const where: Prisma.StudioProjectWhereInput = { creatorId, ...filter };
  const [projects, total] = await Promise.all([
    prisma.studioProject.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: page.skip, take: page.limit }),
    prisma.studioProject.count({ where }),
  ]);
  return { rows: await toRows(creatorId, projects), total };
}

const dates = <T extends { dueDate?: string | null }>({ dueDate, ...rest }: T) => ({
  ...rest,
  ...(dueDate === undefined ? {} : { dueDate: dueDate ? fromDateOnly(dueDate) : null }),
});

async function create(creatorId: string, input: TProjectCreate) {
  await ownClient(creatorId, input.clientId);
  return toRow(await prisma.studioProject.create({ data: { creatorId, ...dates(input) }, include: INCLUDE }));
}

const get = async (creatorId: string, id: string) => {
  await ownProject(creatorId, id);
  return toRow(await prisma.studioProject.findUniqueOrThrow({ where: { id }, include: INCLUDE }));
};

async function update(creatorId: string, id: string, input: TProjectUpdate) {
  const row = await ownProject(creatorId, id);
  if (input.clientId && input.clientId !== row.clientId) {
    await ownClient(creatorId, input.clientId);
    const [invoices, contracts, files] = await Promise.all([
      prisma.studioInvoice.count({ where: { projectId: id } }),
      prisma.studioContract.count({ where: { projectId: id } }),
      prisma.studioFile.count({ where: { projectId: id, deletedAt: null } }),
    ]);
    if (invoices || contracts || files) {
      throw codedError(httpStatus.CONFLICT, 'This project has files, invoices or contracts, so its client cannot be changed.', 'STUDIO_PROJECT_IN_USE');
    }
  }
  return toRow(await prisma.studioProject.update({ where: { id }, data: dates(input), include: INCLUDE }));
}

/** Files, invoices and contracts stay with the client, without a project. */
async function remove(creatorId: string, id: string) {
  await ownProject(creatorId, id);
  await prisma.studioProject.delete({ where: { id } });
  return { id };
}

export const StudioProjectService = { list, create, get, update, remove };
