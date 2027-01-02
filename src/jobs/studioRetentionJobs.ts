import { Prisma } from '../../generated/prisma/client';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { ruleNumber } from '../lib/ruleNumber';
import { emptyStudioFolder } from '../modules/Studio/studio.account';
import { removeContractFolder } from '../modules/Studio/studio.files.storage';
import { lockCreator } from '../modules/Studio/studio.rules';

// What the privacy text promises about deleted accounts and deleted clients. Every job is safe to run twice.

const BATCH = 200;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Contact details of a deleted client go one day before the 30 days are over. */
const CLIENT_KEEP_DAYS = 29;
/** An upload link given out just before the deletion has stopped working long before this. */
const LAST_UPLOAD_MS = HOUR;
/** The legal text promises 7 years. A lower value in the rules is not used. */
const MIN_YEARS = 7;

/** Contact details of clients the creator deleted. The name stays with the invoices and contracts. */
export async function runStudioClientPurge(now = new Date()): Promise<number> {
  const due = {
    source: 'OWN',
    deletedAt: { lte: new Date(now.getTime() - CLIENT_KEEP_DAYS * DAY) },
    OR: [{ email: { not: null } }, { phone: { not: null } }, { company: { not: null } }, { notes: { not: '' } }],
  } satisfies Prisma.StudioClientWhereInput;
  let n = 0;
  for (const { creatorId } of await prisma.studioClient.findMany({ where: due, select: { creatorId: true }, distinct: ['creatorId'] })) {
    try {
      // Locked, so a client who is added again in this moment keeps the new details.
      n += await prisma.$transaction(async (tx) => {
        await lockCreator(tx, creatorId, 'clients');
        return (await tx.studioClient.updateMany({ where: { ...due, creatorId }, data: { email: null, phone: null, company: null, notes: '' } })).count;
      });
    } catch (err) {
      logger.warn({ err, creatorId }, 'deleted Studio clients not cleared yet');
    }
  }
  return n;
}

/**
 * Empties the storage folder of deleted accounts once more, until it worked: the try at the deletion may have
 * failed, and an upload may have landed just after it.
 */
export async function runStudioAccountFiles(now = new Date()): Promise<number> {
  if (!process.env.S3_BUCKET) return 0;
  const rows = await prisma.studioRemoval.findMany({
    where: { createdAt: { lte: new Date(now.getTime() - LAST_UPLOAD_MS) } }, orderBy: [{ triedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }], take: BATCH,
  });
  let n = 0;
  for (const { creatorId } of rows) {
    try {
      await emptyStudioFolder(creatorId);
      n += (await prisma.studioRemoval.deleteMany({ where: { creatorId } })).count;
    } catch (err) {
      logger.error({ err, creatorId }, 'Studio files of a deleted account not removed, trying again later');
      await prisma.studioRemoval.updateMany({ where: { creatorId }, data: { triedAt: now } });
    }
  }
  return n;
}

/** The same day `years` earlier. 29 February becomes 28 February. */
export function yearsBefore(now: Date, years: number): Date {
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  if (d.getUTCMonth() !== now.getUTCMonth()) d.setUTCDate(0);
  return d;
}

/**
 * Invoices, payments and signed contracts of deleted accounts, STUDIO_RECORD_KEEP_YEARS after the last thing that
 * happened to them: sent, paid, refunded or signed. Records of an account that still exists are never touched.
 */
export async function runStudioRecordExpiry(now = new Date()): Promise<number> {
  const cut = Prisma.sql`${yearsBefore(now, Math.max(MIN_YEARS, await ruleNumber('STUDIO_RECORD_KEEP_YEARS'))).toISOString()}::timestamp`;
  const ofDeleted = (creatorId: Prisma.Sql) => Prisma.sql`EXISTS (
    SELECT 1 FROM "creator_profiles" c JOIN "users" u ON u."id" = c."userId" WHERE c."id" = ${creatorId} AND u."deletedAt" IS NOT NULL)`;
  const noNewerMoney = (target: Prisma.Sql) => Prisma.sql`NOT EXISTS (
    SELECT 1 FROM "studio_payments" p WHERE ${target} AND (GREATEST(p."createdAt", p."paidAt") > ${cut}
      OR EXISTS (SELECT 1 FROM jsonb_path_query(p."refundLog", '$[*].at') r WHERE (r #>> '{}')::timestamptz AT TIME ZONE 'UTC' > ${cut})))`;
  let n = 0;

  for (;;) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT i."id" FROM "studio_invoices" i
      WHERE GREATEST(i."createdAt", i."sentAt", i."paidAt") <= ${cut} AND ${ofDeleted(Prisma.sql`i."creatorId"`)} AND ${noNewerMoney(Prisma.sql`p."invoiceId" = i."id"`)}
      LIMIT ${BATCH}`;
    const ids = rows.map((r) => r.id);
    if (!ids.length) break;
    await prisma.$transaction([prisma.studioPayment.deleteMany({ where: { invoiceId: { in: ids } } }), prisma.studioInvoice.deleteMany({ where: { id: { in: ids } } })]);
    n += ids.length;
  }

  for (;;) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT q."id" FROM "studio_booking_requests" q
      WHERE q."createdAt" <= ${cut} AND ${ofDeleted(Prisma.sql`q."creatorId"`)} AND ${noNewerMoney(Prisma.sql`p."requestId" = q."id"`)}
      LIMIT ${BATCH}`;
    const ids = rows.map((r) => r.id);
    if (!ids.length) break;
    await prisma.$transaction([prisma.studioPayment.deleteMany({ where: { requestId: { in: ids } } }), prisma.studioBookingRequest.deleteMany({ where: { id: { in: ids } } })]);
    n += ids.length;
  }

  // Without storage the signed PDF cannot be removed, so the contract waits as well.
  if (process.env.S3_BUCKET) {
    const contracts = await prisma.$queryRaw<{ id: string; creatorId: string }[]>`
      SELECT k."id", k."creatorId" FROM "studio_contracts" k
      WHERE COALESCE(k."decidedAt", k."updatedAt") <= ${cut} AND ${ofDeleted(Prisma.sql`k."creatorId"`)}`;
    for (const c of contracts) {
      try {
        await removeContractFolder(c.creatorId, c.id);
        n += (await prisma.studioContract.deleteMany({ where: { id: c.id } })).count;
      } catch (err) {
        logger.error({ err, contractId: c.id }, 'old signed contract not removed, trying again later');
      }
    }
  }

  // Names and services that no record needs any more.
  const creator = { user: { deletedAt: { not: null } } };
  await prisma.studioClient.deleteMany({ where: { creator, invoices: { none: {} }, contracts: { none: {} } } });
  await prisma.studioService.deleteMany({ where: { creator, requests: { none: {} } } });
  return n;
}
