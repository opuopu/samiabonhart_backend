import { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';

/** City text without case or anything after the first comma: "Austin, TX" and "austin" are the same city. */
export const cityKey = (name: string) => name.split(',')[0].trim().toLowerCase();

/** SQL for a creator's city key (cp = creator_profiles, u = users): their city, else their home city. Same rule as cityKey. */
export const creatorCityKeySql = Prisma.sql`LOWER(TRIM(SPLIT_PART(COALESCE(NULLIF(TRIM(cp."city"), ''), u."homeCity"), ',', 1)))`;

/** Approved creators and clients per city key. A creator without a city counts under their home city. */
export async function cityCounts(): Promise<Map<string, { creators: number; clients: number }>> {
  const rows = await prisma.$queryRaw<{ city: string; creators: number; clients: number }[]>`
    SELECT t."city", COUNT(*) FILTER (WHERE t."kind" = 'CREATOR')::int AS "creators", COUNT(*) FILTER (WHERE t."kind" = 'CLIENT')::int AS "clients"
    FROM (
      SELECT ${creatorCityKeySql} AS "city", 'CREATOR' AS "kind"
      FROM "creator_profiles" cp JOIN "users" u ON u."id" = cp."userId"
      WHERE cp."status" = 'APPROVED' AND u."deletedAt" IS NULL
      UNION ALL
      SELECT LOWER(TRIM(SPLIT_PART(u."homeCity", ',', 1))), 'CLIENT'
      FROM "users" u WHERE u."role" IN ('CLIENT', 'BOTH') AND u."deletedAt" IS NULL
    ) t
    WHERE t."city" <> '' GROUP BY t."city"`;
  return new Map(rows.map((r) => [r.city, { creators: Number(r.creators), clients: Number(r.clients) }]));
}

/** plusUntil: when Plus ends now (null = no Plus, or no end date). compPlus: some of it is free Plus from Makora. */
export async function plusNow(userId: string, now = new Date()) {
  const subs = await prisma.subscription.findMany({
    where: { userId, status: { in: ['TRIAL', 'ACTIVE', 'GRACE'] }, OR: [{ periodEnd: null }, { periodEnd: { gt: now } }] },
    select: { store: true, periodEnd: true },
  });
  const ends = subs.map((s) => s.periodEnd?.getTime() ?? null);
  const plusUntil = ends.length === 0 || ends.includes(null) ? null : new Date(Math.max(...(ends as number[])));
  return { plusUntil, compPlus: subs.some((s) => s.store === 'COMP') };
}
