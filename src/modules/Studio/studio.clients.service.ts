import httpStatus from 'http-status';
import type { Prisma, StudioClient } from '../../../generated/prisma/client';
import { codedError } from '../../errors/AppError';
import type { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { ACCEPTED_BOOKING, lockCreator, notFound, StudioTx } from './studio.rules';
import { StudioValidation, TClientCreate, TClientUpdate } from './studio.validation';

/** Accepted bookings that were really done or are still on. */
const SESSION = {
  ...ACCEPTED_BOOKING,
  status: { in: ['ACCEPTED', 'ON_THE_WAY', 'STARTED', 'DELIVERED', 'CHANGES_REQUESTED', 'DISPUTED', 'RELEASED'] },
} satisfies Prisma.BookingWhereInput;

/**
 * Adds everyone who has an accepted booking with this creator. Safe to run any time: one row per person,
 * and a row the creator archived stays archived. Only the name is copied; email and phone stay with Makora.
 */
export async function syncMakoraClients(creatorId: string): Promise<number> {
  const [booked, known] = await Promise.all([
    prisma.booking.findMany({
      where: { creatorId, ...ACCEPTED_BOOKING },
      select: { clientId: true, client: { select: { displayName: true, handle: true } } },
      distinct: ['clientId'],
    }),
    prisma.studioClient.findMany({ where: { creatorId, makoraUserId: { not: null } }, select: { makoraUserId: true } }),
  ]);
  const have = new Set(known.map((k) => k.makoraUserId));
  const missing = booked.filter((b) => !have.has(b.clientId));
  if (!missing.length) return 0;
  const added = await prisma.studioClient.createMany({
    data: missing.map((b) => ({
      creatorId,
      makoraUserId: b.clientId,
      source: 'MAKORA' as const,
      name: (b.client.displayName || b.client.handle || 'Makora client').slice(0, 120),
    })),
    skipDuplicates: true,
  });
  return added.count;
}

/** Sessions per client row: Makora bookings plus the creator's own calendar events. */
async function sessionCounts(creatorId: string, clients: StudioClient[]): Promise<Map<string, number>> {
  const people = clients.map((c) => c.makoraUserId).filter((x): x is string => !!x);
  const [events, bookings] = await Promise.all([
    prisma.studioEvent.groupBy({ by: ['clientId'], where: { creatorId, clientId: { in: clients.map((c) => c.id) } }, _count: { _all: true } }),
    people.length
      ? prisma.booking.groupBy({ by: ['clientId'], where: { creatorId, clientId: { in: people }, ...SESSION }, _count: { _all: true } })
      : [],
  ]);
  const own = new Map(events.map((e) => [e.clientId, e._count._all]));
  const makora = new Map(bookings.map((b) => [b.clientId, b._count._all]));
  return new Map(clients.map((c) => [c.id, (own.get(c.id) ?? 0) + (c.makoraUserId ? (makora.get(c.makoraUserId) ?? 0) : 0)]));
}

async function toRows(creatorId: string, clients: StudioClient[]) {
  if (!clients.length) return [];
  const [sessions, projects] = await Promise.all([
    sessionCounts(creatorId, clients),
    prisma.studioProject.groupBy({ by: ['clientId'], where: { creatorId, clientId: { in: clients.map((c) => c.id) } }, _count: { _all: true } }),
  ]);
  const projectCount = new Map(projects.map((p) => [p.clientId, p._count._all]));
  return clients.map((c) => {
    const own = c.source === 'OWN';
    return {
      id: c.id,
      name: c.name,
      email: own ? c.email : null,
      phone: own ? c.phone : null,
      company: c.company,
      notes: c.notes,
      source: c.source,
      projectCount: projectCount.get(c.id) ?? 0,
      sessionCount: sessions.get(c.id) ?? 0,
    };
  });
}

const toRow = async (c: StudioClient) => (await toRows(c.creatorId, [c]))[0];

const findOwn = async (creatorId: string, id: string) => {
  const row = await prisma.studioClient.findFirst({ where: { id, creatorId } });
  if (!row) throw notFound('Client');
  return row;
};

async function list(creatorId: string, page: Page, filter: { q?: string; source?: 'MAKORA' | 'OWN' }) {
  await syncMakoraClients(creatorId);
  const has = (q: string) => ({ contains: q.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const });
  const where: Prisma.StudioClientWhereInput = {
    creatorId,
    archivedAt: null,
    ...(filter.source ? { source: filter.source } : {}),
    ...(filter.q ? { OR: [{ name: has(filter.q) }, { company: has(filter.q) }, { source: 'OWN', email: has(filter.q) }] } : {}),
  };
  const [clients, total] = await Promise.all([
    prisma.studioClient.findMany({ where, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: page.skip, take: page.limit }),
    prisma.studioClient.count({ where }),
  ]);
  return { rows: await toRows(creatorId, clients), total };
}

const byEmail = (tx: StudioTx, creatorId: string, email: string) =>
  tx.studioClient.findFirst({ where: { creatorId, source: 'OWN', email }, orderBy: { archivedAt: { sort: 'asc', nulls: 'first' } } });

const clientExists = (clientId: string) => codedError(httpStatus.CONFLICT, 'You already have a client with this email.', 'STUDIO_CLIENT_EXISTS', { clientId });

/** A client who was removed before comes back with the new details, so the old invoices stay with them. */
const create = async (creatorId: string, input: TClientCreate) =>
  toRow(
    await prisma.$transaction(async (tx) => {
      await lockCreator(tx, creatorId, 'clients');
      const same = await byEmail(tx, creatorId, input.email);
      if (same && !same.archivedAt) throw clientExists(same.id);
      if (same) return tx.studioClient.update({ where: { id: same.id }, data: { ...input, archivedAt: null, deletedAt: null } });
      return tx.studioClient.create({ data: { creatorId, source: 'OWN', ...input } });
    }),
  );

const get = async (creatorId: string, id: string) => toRow(await findOwn(creatorId, id));

async function update(creatorId: string, id: string, input: TClientUpdate) {
  const row = await findOwn(creatorId, id);
  if (row.source === 'MAKORA' && (input.email || input.phone)) {
    throw codedError(httpStatus.CONFLICT, 'Contact details of a Makora client stay private. Use the Makora chat.', 'STUDIO_MAKORA_CLIENT');
  }
  return toRow(
    await prisma.$transaction(async (tx) => {
      await lockCreator(tx, creatorId, 'clients');
      if (input.email) {
        const same = await tx.studioClient.findFirst({ where: { creatorId, source: 'OWN', email: input.email, id: { not: id } } });
        if (same) throw clientExists(same.id);
      }
      return tx.studioClient.update({ where: { id }, data: input });
    }),
  );
}

const WAS_SENT = { OR: [{ sentAt: { not: null } }, { status: { not: 'DRAFT' as const } }] };
const isForeignKey = (err: unknown) => ['P2003', 'P2014'].includes((err as { code?: string } | null)?.code ?? '');

/**
 * Removes the client with their projects and drafts. Archived instead when something was sent to them
 * (those records stay), and for a Makora client, who would otherwise come back with the next sync.
 * Of an archived own client the name stays with the records; a job clears the contact details (runStudioClientPurge).
 */
async function remove(creatorId: string, id: string) {
  const row = await findOwn(creatorId, id);
  const archive = async () => {
    const now = new Date();
    await prisma.studioClient.update({
      where: { id }, data: { archivedAt: row.archivedAt ?? now, ...(row.source === 'OWN' ? { deletedAt: row.deletedAt ?? now } : {}) },
    });
    return { id, archived: true };
  };
  const [invoices, contracts] = await Promise.all([
    prisma.studioInvoice.count({ where: { clientId: id, ...WAS_SENT } }),
    prisma.studioContract.count({ where: { clientId: id, ...WAS_SENT } }),
  ]);
  if (row.source === 'MAKORA' || invoices || contracts) return archive();
  try {
    await prisma.$transaction(async (tx) => {
      await tx.studioInvoice.deleteMany({ where: { clientId: id, status: 'DRAFT', sentAt: null } });
      await tx.studioContract.deleteMany({ where: { clientId: id, status: 'DRAFT', sentAt: null } });
      await tx.studioClient.delete({ where: { id } });
    });
  } catch (err) {
    // Something was sent in the same moment: keep it.
    if (isForeignKey(err)) return archive();
    throw err;
  }
  return { id, archived: false };
}

/** From the phone's contacts. Contacts without a usable email, and people already here, are skipped. */
async function importContacts(creatorId: string, contacts: unknown[]) {
  const people = new Map<string, { name: string; email: string; phone: string | null }>();
  for (const raw of contacts) {
    const c = StudioValidation.contact.safeParse(raw);
    if (c.success && !people.has(c.data.email)) people.set(c.data.email, c.data);
  }
  const added = await prisma.$transaction(async (tx) => {
    await lockCreator(tx, creatorId, 'clients');
    const known = await tx.studioClient.findMany({ where: { creatorId, source: 'OWN', email: { in: [...people.keys()] } }, select: { id: true, email: true, archivedAt: true } });
    const active = new Set(known.filter((k) => !k.archivedAt).map((k) => k.email));
    const back = known.filter((k) => k.archivedAt && !active.has(k.email));
    if (back.length) await tx.studioClient.updateMany({ where: { id: { in: back.map((b) => b.id) } }, data: { archivedAt: null, deletedAt: null } });
    const all = new Set(known.map((k) => k.email));
    const fresh = [...people.values()].filter((p) => !all.has(p.email));
    if (fresh.length) await tx.studioClient.createMany({ data: fresh.map((p) => ({ creatorId, source: 'OWN' as const, ...p })) });
    return fresh.length + back.length;
  });
  return { added, skipped: contacts.length - added };
}

export const StudioClientService = { list, create, get, update, remove, importContacts };
