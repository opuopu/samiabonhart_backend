import { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { SIGNUP_AREA_RULE } from './signupArea.constant';
import { isAreaLimited } from './signupArea.service';

// Keeps CreatorProfile.marketOpen in step with the markets (ADR-0025).
// A market is a city; `signupOpen` means On.

type TDb = Pick<typeof prisma, 'businessRule' | '$queryRaw'>;

/** Read through `db`, not the cache: an admin may be changing the rule in this same transaction. */
async function limitOff(db: TDb): Promise<boolean> {
  const row = await db.businessRule.findUnique({ where: { key: SIGNUP_AREA_RULE }, select: { value: true } });
  return !(row?.value === true || row?.value === 'true');
}

/**
 * Same rule as inArea(): the saved point decides, and the city name counts only without a point.
 * u = users, cp = creator_profiles.
 */
const IN_OPEN_MARKET = Prisma.sql`EXISTS (
  SELECT 1 FROM "cities" c WHERE c."signupOpen" AND CASE
    WHEN u."lat" IS NOT NULL AND u."lng" IS NOT NULL THEN
      c."lat" IS NOT NULL AND c."lng" IS NOT NULL
      AND 3958.8 * 2 * ASIN(SQRT(LEAST(1,
        POWER(SIN(RADIANS(c."lat" - u."lat") / 2), 2)
        + COS(RADIANS(u."lat")) * COS(RADIANS(c."lat")) * POWER(SIN(RADIANS(c."lng" - u."lng") / 2), 2)
      ))) <= c."signupRadiusMi"
    ELSE
      LOWER(TRIM(SPLIT_PART(c."name", ',', 1))) <> ''
      AND LOWER(TRIM(SPLIT_PART(c."name", ',', 1))) = LOWER(TRIM(SPLIT_PART(COALESCE(NULLIF(TRIM(cp."city"), ''), u."homeCity"), ',', 1)))
  END)`;

type TChanged = { marketOpen: boolean; online: boolean; availableUntil: Date | null };

/** Were live and lose their market: nothing to announce when it opens again. The date is OPENING_SETTLED. */
const SETTLE_LIVE = Prisma.sql`
      "openToldAt" = CASE WHEN NOT t."open" AND p."status" = 'APPROVED' AND p."idStatus" = 'VERIFIED' AND p."payoutReady" AND p."marketOpen"
        THEN TIMESTAMP '1970-01-01 00:00:00' ELSE p."openToldAt" END,`;

/** Writes only the rows that change. A closed market also ends "Available now". */
async function recalc(db: TDb, only: Prisma.Sql, settle = false): Promise<TChanged[]> {
  const off = await limitOff(db);
  return db.$queryRaw<TChanged[]>(Prisma.sql`
    UPDATE "creator_profiles" p SET${settle ? SETTLE_LIVE : Prisma.empty}
      "marketOpen" = t."open",
      "online" = p."online" AND t."open",
      "availableUntil" = CASE WHEN t."open" THEN p."availableUntil" END
    FROM (
      SELECT cp."id", ${off ? Prisma.sql`TRUE` : IN_OPEN_MARKET} AS "open"
      FROM "creator_profiles" cp JOIN "users" u ON u."id" = cp."userId"
      WHERE ${only}
    ) t
    WHERE t."id" = p."id" AND (p."marketOpen" <> t."open" OR (p."online" AND NOT t."open"))
    RETURNING p."marketOpen", p."online", p."availableUntil"`);
}

/**
 * All creators. Run after a city is added, edited or switched, and after SIGNUP_AREA_LIMIT changes.
 * Pass the transaction to do it together with that change. `switchedOff`: a city was switched off, so its live
 * creators are not messaged when it opens again. Returns how many profiles changed.
 */
export const recalcMarkets = async (tx?: TDb, switchedOff = false): Promise<number> =>
  (await recalc(tx ?? prisma, Prisma.sql`TRUE`, switchedOff)).length;

/** One creator. Run after their point or city changes, and when the profile is created. Returns the new values, or null when nothing changed. */
export const recalcCreatorMarket = async (userId: string, tx?: TDb): Promise<TChanged | null> =>
  (await recalc(tx ?? prisma, Prisma.sql`cp."userId" = ${userId}`))[0] ?? null;

/**
 * GET /signup-area/markets. `name` is for showing; `city` is the plain city name the app saves on a profile,
 * because the public city pages match on it. Without a limit every city counts as open.
 */
export async function listMarkets() {
  const [limited, cities] = await Promise.all([
    isAreaLimited(),
    prisma.city.findMany({
      where: { active: true, lat: { not: null }, lng: { not: null } },
      select: { id: true, name: true, label: true, region: true, signupOpen: true, lat: true, lng: true },
    }),
  ]);
  return cities
    .map((c) => ({
      id: c.id, name: c.label?.trim() || c.name, city: c.name.split(',')[0].trim(), region: c.region ?? null,
      open: c.signupOpen || !limited, lat: c.lat, lng: c.lng,
    }))
    .sort((a, b) => Number(b.open) - Number(a.open) || a.name.localeCompare(b.name));
}
