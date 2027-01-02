import httpStatus from 'http-status';
import type { CreatorStatus, Prisma, StudioClient, StudioProfile } from '../../../generated/prisma/client';
import { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { SEEN_BY_CREATOR } from '../Booking/booking.constant';
import { isTimeZone } from './studio.time';

export type StudioTx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

export const notFound = (what: string) => codedError(httpStatus.NOT_FOUND, `${what} not found.`, 'STUDIO_NOT_FOUND');

/**
 * What a client's own link (invoice, contract) may still do. GONE: the account was deleted. PAUSED: suspended or
 * removed by Makora, so it can be read but not paid or signed. A plan that ended, leaving Makora or Studio being
 * switched off changes nothing for what was already sent.
 */
export const linkState = (c: { status: CreatorStatus; user: { deletedAt: Date | null; suspendedAt: Date | null } }): 'OPEN' | 'PAUSED' | 'GONE' =>
  c.user.deletedAt ? 'GONE' : c.user.suspendedAt || c.status === 'SUSPENDED' ? 'PAUSED' : 'OPEN';

/** One thing at a time for this creator, until the transaction ends. */
export const lockCreator = (tx: StudioTx, creatorId: string, what: 'clients' | 'files' | 'services' | 'times') =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`studio:${what}:${creatorId}`}))`;

/** Bookings that make someone a Makora client in Studio: accepted once, whatever came after. */
export const ACCEPTED_BOOKING = { acceptedAt: { not: null } } satisfies Prisma.BookingWhereInput;

/**
 * Rule R1: no Studio invoice, contract or deposit for someone this creator met on Makora.
 * True for a Makora client, and for an own client whose email belongs to a person who booked this creator
 * on Makora. A request that still waits for an answer counts too, so declining it does not open a way around.
 */
export async function isMakoraClient(creatorId: string, client: Pick<StudioClient, 'source' | 'email' | 'makoraUserId'>): Promise<boolean> {
  if (client.source === 'MAKORA' || client.makoraUserId) return true;
  const email = client.email?.trim().toLowerCase();
  if (!email) return false;
  const booked = await prisma.booking.findMany({
    where: {
      creatorId,
      client: { email: { equals: email, mode: 'insensitive' } },
      OR: [ACCEPTED_BOOKING, { status: 'REQUESTED', ...SEEN_BY_CREATOR }],
    },
    select: { client: { select: { email: true } } },
    distinct: ['clientId'],
  });
  // The database match treats "_" as any character, so compare once more.
  return booked.some((b) => b.client.email.toLowerCase() === email);
}

export const makoraClientError = () =>
  codedError(httpStatus.CONFLICT, 'This client booked you on Makora. Use a Makora booking for work with them.', 'STUDIO_MAKORA_CLIENT');

/** Ids sent by the app must be this creator's own rows; anything else is a 404. */
export async function ownClient(creatorId: string, id: string, db: StudioTx | typeof prisma = prisma) {
  const row = await db.studioClient.findFirst({ where: { id, creatorId, archivedAt: null } });
  if (!row) throw notFound('Client');
  return row;
}

export async function ownProject(creatorId: string, id: string, db: StudioTx | typeof prisma = prisma) {
  const row = await db.studioProject.findFirst({ where: { id, creatorId } });
  if (!row) throw notFound('Project');
  return row;
}

const DEFAULTS: Omit<StudioProfile, 'creatorId' | 'createdAt' | 'updatedAt'> = {
  businessName: null,
  logoFileId: null,
  address: null,
  taxIdEnc: null,
  invoicePrefix: '',
  nextInvoiceNo: 1,
  defaultTerms: '',
  defaultTaxBp: 0,
  remindersOn: true,
  reminderDays: [-3, 0, 3, 7],
  taxSetAsidePct: 25,
  bookingLinkOn: false,
  welcomeSeenAt: null,
  setupDismissedAt: null,
  timeZone: 'America/New_York',
};

/** Saved settings, or the defaults. Reading never creates the row: having one is what opens read-only access. */
export async function studioSettings(creatorId: string): Promise<typeof DEFAULTS> {
  const saved = await prisma.studioProfile.findUnique({ where: { creatorId } });
  return saved ?? { ...DEFAULTS, ...(await firstTimeZone(creatorId)) };
}

/** The zone a new settings row starts with: the one of the creator's weekly hours, so clients see the right times. */
export async function firstTimeZone(creatorId: string, db: Pick<Prisma.TransactionClient, 'creatorProfile'> = prisma): Promise<{ timeZone?: string }> {
  const c = await db.creatorProfile.findUnique({ where: { id: creatorId }, select: { availability: true } });
  const zone = (c?.availability as { timezone?: unknown } | null | undefined)?.timezone;
  return typeof zone === 'string' && isTimeZone(zone) ? { timeZone: zone } : {};
}
