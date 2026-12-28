import { Prisma } from '../../../generated/prisma/client';
import { logger } from '../../lib/logger';
import { notify } from '../../lib/notify';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { isLive } from '../CreatorProfile/creatorLive';
import { MILES_TO_METERS } from './discovery.constant';

export const CREATOR_JOINED = 'discovery.creator_joined';
const QUIET_HOURS = 24;

/** Record that the user saw the empty-city state (one row per user). */
export function markSeen(userId: string, placeName?: string) {
  return prisma.emptyStateSeen.upsert({
    where: { userId },
    create: { userId, placeName: placeName ?? null },
    update: { placeName: placeName ?? null, seenAt: new Date() },
    select: { userId: true, seenAt: true },
  });
}

/**
 * Call when a creator is approved, ID-verified or ready for payouts. If the creator now shows in search,
 * tell users who saw the empty state and now have it inside their free search radius. Never throws.
 */
export async function notifyCreatorJoined(creatorUserId: string): Promise<number> {
  try {
    const cp = await prisma.creatorProfile.findUnique({
      where: { userId: creatorUserId },
      select: { status: true, idStatus: true, payoutReady: true, marketOpen: true, vacationUntil: true },
    });
    if (!cp || !isLive(cp)) return 0;
    // On vacation = hidden from search, so nobody should be told this creator is near.
    if (cp.vacationUntil && cp.vacationUntil.getTime() > Date.now()) return 0;
    const radiusM = (await ruleNumber('FREE_MAX_RADIUS_MI')) * MILES_TO_METERS;
    const since = new Date(Date.now() - QUIET_HOURS * 3600_000);
    const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT v."userId" AS "id" FROM "empty_state_seen" v
      JOIN "users" me ON me."id" = v."userId"
      JOIN "users" c ON c."id" = ${creatorUserId}
      WHERE me."deletedAt" IS NULL AND me."id" <> c."id"
        AND me."location" IS NOT NULL AND c."location" IS NOT NULL
        AND ST_DWithin(me."location", c."location", ${radiusM})
        AND NOT EXISTS (SELECT 1 FROM "notifications" n WHERE n."userId" = me."id"
          AND n."type" = ${CREATOR_JOINED} AND n."createdAt" > ${since})`);
    for (const r of rows) {
      await notify(r.id, CREATOR_JOINED, { creatorId: creatorUserId }, {
        title: 'A creator just joined near you',
        body: 'Open Makora to take a look.',
        email: false,
      });
    }
    return rows.length;
  } catch (err) {
    logger.warn({ err }, 'creator-joined push failed');
    return 0;
  }
}
