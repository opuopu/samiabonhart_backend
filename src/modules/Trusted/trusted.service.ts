import { getBusinessRule } from '../../lib/businessRules';
import { isIdVerified } from '../../lib/idVerified';
import { prisma } from '../../lib/prisma';

export type TrustedStats = {
  completedCount: number;
  uniqueClients: number;
  ratingSum: number;
  ratingCount: number;
  cancelCount: number;
  idVerified: boolean;
  hasTrustedLossStrike: boolean;
};

export type TrustedRules = {
  minBookings: number;
  minClients: number;
  minRating: number;
  maxCancelRate: number;
  requiresVerified: boolean;
};

/** Share of cancelled bookings, 0..1. 0 without any booking. */
export const cancelRateOf = (s: Pick<TrustedStats, 'completedCount' | 'cancelCount'>) => s.cancelCount / Math.max(1, s.completedCount + s.cancelCount);

/** Pure rule check. All thresholds come from BusinessRule (inclusive edges). */
export function meetsTrusted(s: TrustedStats, r: TrustedRules): boolean {
  if (s.hasTrustedLossStrike) return false;
  if (r.requiresVerified && !s.idVerified) return false;
  if (s.completedCount < r.minBookings) return false;
  if (s.uniqueClients < r.minClients) return false;
  if (s.ratingCount === 0 || s.ratingSum / s.ratingCount < r.minRating) return false;
  return cancelRateOf(s) <= r.maxCancelRate;
}

export async function loadTrustedRules(): Promise<TrustedRules> {
  const [minBookings, minClients, minRating, maxCancelRate, requiresVerified] = await Promise.all([
    getBusinessRule<number>('TRUSTED_MIN_BOOKINGS'),
    getBusinessRule<number>('TRUSTED_MIN_CLIENTS'),
    getBusinessRule<number>('TRUSTED_MIN_RATING'),
    getBusinessRule<number>('TRUSTED_MAX_CANCEL_RATE'),
    getBusinessRule<boolean>('TRUSTED_REQUIRES_VERIFIED'),
  ]);
  return { minBookings, minClients, minRating, maxCancelRate, requiresVerified };
}

type TBookingReader = Pick<typeof prisma, 'booking'>;

/** Different clients with a completed booking. */
export async function countUniqueClients(db: TBookingReader, creatorId: string): Promise<number> {
  const rows = await db.booking.findMany({ where: { creatorId, status: 'RELEASED' }, distinct: ['clientId'], select: { clientId: true } });
  return new Set(rows.map((r) => r.clientId)).size;
}

/** Recompute the Trusted badge for one creator profile. Returns the new value. */
export async function refreshTrusted(creatorId: string, rules?: TrustedRules): Promise<boolean> {
  const c = await prisma.creatorProfile.findUnique({ where: { id: creatorId } });
  if (!c) return false;
  const r = rules ?? (await loadTrustedRules());
  const [uniqueClients, lossStrikes, user] = await Promise.all([
    countUniqueClients(prisma, creatorId),
    prisma.strike.count({ where: { userId: c.userId, level: { in: ['TRUSTED_LOSS', 'REMOVAL'] }, liftedAt: null } }),
    prisma.user.findUnique({ where: { id: c.userId }, select: { idStatus: true, blueCheck: true } }),
  ]);
  const trusted = meetsTrusted(
    {
      completedCount: c.completedCount,
      uniqueClients,
      ratingSum: c.ratingSum,
      ratingCount: c.ratingCount,
      cancelCount: c.cancelCount,
      idVerified: isIdVerified(user),
      hasTrustedLossStrike: lossStrikes > 0,
    },
    r,
  );
  if (trusted !== c.trusted || uniqueClients !== c.uniqueClients) {
    await prisma.creatorProfile.update({ where: { id: creatorId }, data: { trusted, uniqueClients } });
  }
  return trusted;
}

/** Nightly job: re-check every approved creator. Call from a scheduler. */
export async function runTrustedJob(): Promise<{ checked: number; changed: number }> {
  const rules = await loadTrustedRules();
  let checked = 0;
  let changed = 0;
  let cursor: string | undefined;
  for (;;) {
    const batch = await prisma.creatorProfile.findMany({
      where: { status: 'APPROVED' },
      select: { id: true, trusted: true },
      orderBy: { id: 'asc' },
      take: 200,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (batch.length === 0) break;
    for (const b of batch) {
      const now = await refreshTrusted(b.id, rules);
      checked++;
      if (now !== b.trusted) changed++;
    }
    cursor = batch[batch.length - 1].id;
  }
  return { checked, changed };
}
