import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { statusNow, withContract, withEntry } from '../modules/Studio/studioContract.shared';
import { deliverSigned } from '../modules/Studio/studioContract.sign';

const BATCH = 50;
const RETRY_AFTER_MS = 10 * 60 * 1000;
/** After this the creator still has the signed PDF in the app. */
const RETRY_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/** Sent contracts nobody signed in time. */
export async function runStudioContractExpiry(now: Date = new Date()): Promise<number> {
  const due = await prisma.studioContract.findMany({ where: { status: 'SENT', expiresAt: { lte: now } }, select: { id: true }, take: BATCH });
  let n = 0;
  for (const { id } of due) {
    n += await withContract(id, async (tx, c) => {
      if (c.status !== 'SENT' || statusNow(c, now) !== 'EXPIRED') return 0;
      const done = await tx.studioContract.updateMany({
        where: { id, status: 'SENT' }, data: { status: 'EXPIRED', audit: withEntry(c, { kind: 'EXPIRED', at: now.toISOString() }) },
      });
      return done.count;
    });
  }
  return n;
}

/** Signed contracts whose PDF or emails did not work yet. updatedAt is moved first, so two servers never take the same one. */
export async function runStudioSignedCopies(now: Date = new Date()): Promise<number> {
  const waiting = await prisma.studioContract.findMany({
    where: {
      status: 'SIGNED', signedMailAt: null,
      updatedAt: { lte: new Date(now.getTime() - RETRY_AFTER_MS) },
      decidedAt: { gt: new Date(now.getTime() - RETRY_FOR_MS) },
    },
    select: { id: true, updatedAt: true },
    orderBy: { updatedAt: 'asc' },
    take: BATCH,
  });
  let n = 0;
  for (const { id, updatedAt } of waiting) {
    const claimed = await prisma.studioContract.updateMany({ where: { id, signedMailAt: null, updatedAt }, data: { updatedAt: now } });
    if (claimed.count === 0) continue;
    try {
      if (await deliverSigned(id)) n++;
    } catch (err) {
      logger.warn({ err, contractId: id }, 'signed contract copy failed again');
    }
  }
  return n;
}
