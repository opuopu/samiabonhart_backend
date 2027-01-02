import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { collectUserData } from './dataExport.collect';
import { exportLink, exportStorageOn, newExportKey, putExport, removeExport } from './dataExport.storage';
import { zipStored } from './zip';

// A copy of a person's own data as a zip with JSON files. One row per person: asking claims the row, the job
// makes the file, and the file and the row go after KEEP_MS or with the account.

const HOUR = 3_600_000;
const AGAIN_MS = 24 * HOUR;
const KEEP_MS = 7 * 24 * HOUR;
const MAX_TRIES = 3;
/** A copy that is being made is not picked up a second time before this. */
const TRY_MS = 15 * 60_000;
const BATCH = 5;

type TState = { status: 'NONE' | 'PREPARING' | 'READY' | 'FAILED'; url: string | null; expiresAt: Date | null };
const state = (status: TState['status']): TState => ({ status, url: null, expiresAt: null });

/** Ask for a copy. Asking again while it is being made changes nothing; after a failure it may be asked for at once. */
export async function requestDataExport(userId: string, now = new Date()): Promise<{ status: 'PREPARING' }> {
  if (!exportStorageOn()) throw codedError(httpStatus.SERVICE_UNAVAILABLE, 'We cannot prepare your data right now. Try again later.', 'EXPORT_UNAVAILABLE');
  const fresh = { status: 'PREPARING' as const, requestedAt: now, nextTryAt: now, tries: 0, readyAt: null, expiresAt: new Date(now.getTime() + KEEP_MS) };
  if ((await prisma.dataExport.createMany({ data: [{ userId, ...fresh }], skipDuplicates: true })).count) return { status: 'PREPARING' };
  const again = await prisma.dataExport.updateMany({
    where: { userId, OR: [{ status: 'FAILED' }, { status: 'READY', requestedAt: { lte: new Date(now.getTime() - AGAIN_MS) } }] },
    data: fresh, // storageKey stays, so the job can remove the old file first
  });
  if (again.count) return { status: 'PREPARING' };
  const row = await prisma.dataExport.findUnique({ where: { userId } });
  if (row?.status === 'PREPARING') return { status: 'PREPARING' };
  throw codedError(httpStatus.TOO_MANY_REQUESTS, 'You can ask for a copy of your data once every 24 hours. Try again later.', 'EXPORT_LIMIT');
}

export async function getDataExport(userId: string, now = new Date()): Promise<TState> {
  const row = await prisma.dataExport.findUnique({ where: { userId } });
  if (!row || row.expiresAt <= now) return state('NONE');
  if (row.status !== 'READY' || !row.storageKey) return state(row.status === 'READY' ? 'FAILED' : row.status);
  return { status: 'READY', url: await exportLink(row.storageKey, row.readyAt ?? row.requestedAt), expiresAt: row.expiresAt };
}

/** Makes one copy. False when somebody else has it, or the account was deleted in the meantime. */
async function makeExport(row: { userId: string; tries: number; storageKey: string | null }, now: Date): Promise<boolean> {
  const { userId } = row;
  const mine = { userId, status: 'PREPARING' as const, tries: row.tries + 1 };
  const claimed = await prisma.dataExport.updateMany({
    where: { userId, status: 'PREPARING', tries: row.tries, nextTryAt: { lte: now } },
    data: { tries: row.tries + 1, nextTryAt: new Date(now.getTime() + TRY_MS) },
  });
  if (!claimed.count) return false;
  // The key is saved before the upload, so there is never a file nobody knows about.
  if (row.storageKey) await removeExport(row.storageKey);
  const storageKey = newExportKey(userId);
  if (!(await prisma.dataExport.updateMany({ where: mine, data: { storageKey } })).count) return false;

  const files = await collectUserData(userId, now);
  if (!files) {
    await prisma.dataExport.updateMany({ where: mine, data: { status: 'FAILED' } });
    return false;
  }
  await putExport(storageKey, zipStored(files, now));
  const done = await prisma.dataExport.updateMany({
    where: { ...mine, storageKey },
    data: { status: 'READY', readyAt: now, expiresAt: new Date(now.getTime() + KEEP_MS) },
  });
  if (!done.count) {
    await removeExport(storageKey);
    return false;
  }
  tell(userId, 'account.export_ready', {}, 'Your data copy is ready', 'Open Makora to download it. We delete the file after 7 days.');
  return true;
}

/** Job: makes the copies people asked for. After MAX_TRIES the copy is marked as failed and can be asked for again. */
export async function runDataExports(now = new Date()): Promise<number> {
  if (!exportStorageOn()) return 0;
  const due = await prisma.dataExport.findMany({ where: { status: 'PREPARING', nextTryAt: { lte: now } }, orderBy: { requestedAt: 'asc' }, take: BATCH });
  let n = 0;
  for (const row of due) {
    if (row.tries < MAX_TRIES) {
      try {
        if (await makeExport(row, now)) n++;
        continue;
      } catch (err) {
        logger.error({ err, userId: row.userId }, 'data copy not made');
        if (row.tries + 1 < MAX_TRIES) continue;
      }
    }
    await prisma.dataExport.updateMany({ where: { userId: row.userId, status: 'PREPARING', tries: { gte: MAX_TRIES } }, data: { status: 'FAILED' } });
  }
  return n;
}

async function dropExport(row: { userId: string; storageKey: string | null }, now: Date): Promise<number> {
  if (row.storageKey) await removeExport(row.storageKey);
  // Asked for again in this moment: that row has a later end and stays. The row also stays while the job may still be
  // uploading, so a file that lands after this is removed by the next run.
  return (await prisma.dataExport.deleteMany({ where: { userId: row.userId, storageKey: row.storageKey, expiresAt: { lte: now }, nextTryAt: { lte: now } } })).count;
}

/** Job: removes copies that are 7 days old, and those of deleted accounts that could not be removed at once. */
export async function runDataExportCleanup(now = new Date()): Promise<number> {
  let n = 0;
  for (const row of await prisma.dataExport.findMany({ where: { expiresAt: { lte: now } }, orderBy: { expiresAt: 'asc' }, take: 200 })) {
    try {
      n += await dropExport(row, now);
    } catch (err) {
      logger.error({ err, userId: row.userId }, 'old data copy not removed, trying again later');
    }
  }
  return n;
}

/** Part of deleting an account: nothing can be opened or finished any more. The file goes right after, or with the cleanup job. */
export const endDataExport = (tx: Pick<typeof prisma, 'dataExport'>, userId: string, now: Date) =>
  tx.dataExport.updateMany({ where: { userId }, data: { status: 'FAILED', expiresAt: now } });

/** Best effort after the account is gone: a storage failure is logged and the cleanup job does it again. */
export async function removeDataExport(userId: string, now = new Date()): Promise<void> {
  try {
    const row = await prisma.dataExport.findUnique({ where: { userId } });
    if (row) await dropExport(row, now);
  } catch (err) {
    logger.warn({ err, userId }, 'account delete: removing the data copy failed');
  }
}
