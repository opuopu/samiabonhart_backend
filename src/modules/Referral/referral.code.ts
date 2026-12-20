import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';

const FIRST_NUMBER = 10;
const MAX_NAME = 12;
const letters = (s: string) => s.normalize('NFD').toUpperCase().replace(/[^A-Z]/g, '').slice(0, MAX_NAME);

/** First name in capitals, letters only. Falls back to the full name and the handle for names without A-Z. */
export function codeName(displayName: string, handle = ''): string {
  return letters(displayName.trim().split(/\s+/)[0] ?? '') || letters(displayName) || letters(handle) || 'MAKORA';
}

/** The creator's referral code, made on the first call. Safe to call twice at once. */
export async function ensureReferralCode(creator: { id: string; userId: string; displayName: string }) {
  for (let i = 0; i < 5; i++) {
    const existing = await prisma.creatorReferralCode.findUnique({ where: { creatorId: creator.id } });
    if (existing) return existing;
    const user = await prisma.user.findUnique({ where: { id: creator.userId }, select: { handle: true } });
    const name = codeName(creator.displayName, user?.handle);
    const rows = await prisma.creatorReferralCode.findMany({ where: { code: { startsWith: name } }, select: { code: true } });
    const taken = new Set(rows.map((r) => r.code));
    let n = FIRST_NUMBER;
    while (taken.has(`${name}${n}`)) n++;
    try {
      return await prisma.creatorReferralCode.create({ data: { creatorId: creator.id, code: `${name}${n}` } });
    } catch (err) {
      if ((err as { code?: string }).code !== 'P2002') throw err; // taken meanwhile: look again
    }
  }
  throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, 'Could not create a referral code');
}

/**
 * Codes for creators approved before codes existed. Runs on every start and makes missing ones only, so two
 * servers starting together are fine. A failure is logged and never stops the start: the next one tries again.
 */
export async function ensureMissingReferralCodes(): Promise<number> {
  let made = 0;
  try {
    const creators = await prisma.creatorProfile.findMany({
      where: { status: 'APPROVED', referralCode: { is: null } },
      select: { id: true, userId: true, displayName: true },
      orderBy: { id: 'asc' },
    });
    for (const c of creators) {
      try {
        await ensureReferralCode(c);
        made++;
      } catch (err) {
        logger.warn({ err, creatorId: c.id }, 'referral code not created, will retry on the next start');
      }
    }
  } catch (err) {
    logger.error({ err }, 'missing referral codes not checked');
  }
  return made;
}
