import httpStatus from 'http-status';
import { Prisma } from '../../../generated/prisma/client';
import type { CreatorProfile } from '../../../generated/prisma/client';
import { codedError } from '../../errors/AppError';
import type { prisma } from '../../lib/prisma';

// A creator is live when all four hold: approved, ID verified, payouts ready and their market is On (ADR-0025).
// Nothing stores "live": it is always read from these columns. Use these helpers wherever a creator
// is shown to other people or can be booked. Bookings, chats and payouts that exist do not depend on it.

export const CREATOR_NOT_LIVE = 'CREATOR_NOT_LIVE';

/** Prisma filter on CreatorProfile. */
export const LIVE_WHERE = { status: 'APPROVED', idStatus: 'VERIFIED', payoutReady: true, marketOpen: true } as const;

/** The same filter in SQL (cp = creator_profiles). */
export const LIVE_SQL = Prisma.sql`(cp."status" = 'APPROVED' AND cp."idStatus" = 'VERIFIED' AND cp."payoutReady" = true AND cp."marketOpen" = true)`;

/**
 * CreatorProfile.openToldAt: null = not told that their city opened; a real date = told then;
 * this date = nothing to announce, because they were approved in an open city or were live in it.
 */
export const OPENING_SETTLED = new Date(0);

/** Run just before these creators stop being live, so the opening is not shown to them as news later. */
export const settleOpening = (db: { creatorProfile: Pick<typeof prisma.creatorProfile, 'updateMany'> }, where: { userId?: string; payoutAccountRef?: string }) =>
  db.creatorProfile.updateMany({ where: { ...where, ...LIVE_WHERE }, data: { openToldAt: OPENING_SETTLED } });

export type TLiveFields = Pick<CreatorProfile, 'status' | 'idStatus' | 'payoutReady' | 'marketOpen'>;

/** What still keeps a creator from being live, in the order of the steps. Only for the creator. */
export function notLiveReasons(c: TLiveFields): ('approved' | 'id' | 'payout' | 'market')[] {
  return [
    ...(c.status === LIVE_WHERE.status ? [] : ['approved' as const]),
    ...(c.idStatus === LIVE_WHERE.idStatus ? [] : ['id' as const]),
    ...(c.payoutReady === true ? [] : ['payout' as const]),
    ...(c.marketOpen === true ? [] : ['market' as const]),
  ];
}

export const isLive = (c: TLiveFields): boolean => notLiveReasons(c).length === 0;

/** For someone booking this creator: 409. The reason is the creator's business. */
export function assertBookable(c: TLiveFields, message = 'This creator is not taking bookings right now'): void {
  if (!isLive(c)) throw codedError(httpStatus.CONFLICT, message, CREATOR_NOT_LIVE);
}

/** For the creator's own actions (going online, sending an offer): 403 with what is missing. */
export function assertSelfLive(c: TLiveFields): void {
  const missing = notLiveReasons(c);
  if (missing.length) throw codedError(httpStatus.FORBIDDEN, 'Your creator profile is not live yet. Finish the steps to go live first.', CREATOR_NOT_LIVE, { missing });
}
