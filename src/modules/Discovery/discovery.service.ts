import { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { haversineMi } from '../../lib/geo';
import { creatorVisibleSql, areaVisible } from '../../lib/mapVisibility';
import { prisma } from '../../lib/prisma';
import { isPlus } from '../../lib/plus';
import {
  MILES_TO_METERS,
  DEFAULT_PAGE_LIMIT,
  MIN_FEATURED_RATING,
  UpgradeRequiredError,
} from './discovery.constant';
import { youBlocked } from '../Block/block.answer';
import { hiddenByBlock } from '../Block/block.hides';
import { ACTIVE_STATUSES } from '../Booking/booking.constant';
import { isAvailableNow } from '../CreatorProfile/availableNow';
import { LIVE_SQL, LIVE_WHERE } from '../CreatorProfile/creatorLive';
import { goalSql } from '../Offer/offer.goals';
import { isRemote } from '../Offer/offer.remote';
import { LISTED_OFFER, offersFor } from '../Offer/offer.view';
import { studioTimes } from '../Studio/studio.busy';
import { freeSlots, weeklyWindows, zonedToUtc } from './discovery.slots';
import { CreatorsQuery } from './discovery.validation';
import { GENRE_LINKS_SELECT, genreIdsSql, genreTextSql, tagsOf } from '../Genre/genre.links';

/** CreatorsQuery plus filters only smart search sets (ADR-0018). */
export type RunQuery = CreatorsQuery & { skills?: string[] };
import { hiddenUrls, visibleUrl } from '../Moderation/moderation.service';

type Row = {
  id: string;
  creatorProfileId: string;
  displayName: string;
  handle: string;
  avatarUrl: string | null;
  blueCheck: boolean;
  /** NULL in the database until the creator picks one; a raw query does not turn it into []. */
  skills: string[] | null;
  distanceM: number;
  lat: number | null;
  lng: number | null;
  ratingAvg: number | null;
  ratingCount: number;
  online: boolean;
  featured: boolean;
  fromPriceCents: number | null;
  total: bigint | number;
};

export type Teaser = {
  locked: true;
  blurredPhoto: true;
  role: string;
  distanceMi: number;
  /** Snapped to a 0.1 degree grid (about 11 km) so the app can draw a blurred pin. */
  lat: number | null;
  lng: number | null;
};

/** On and not past its end time (ADR-0019). Columns hold UTC without a zone, so compare in UTC. */
const ONLINE_SQL = Prisma.sql`(cp."online" = true AND COALESCE(cp."availableUntil" > (now() AT TIME ZONE 'UTC'), false))`;

/** The creator has Plus right now. Same rule as isPlus(). */
export const CREATOR_PLUS_SQL = Prisma.sql`EXISTS (SELECT 1 FROM "subscriptions" s WHERE s."userId" = cp."userId" AND s."status" IN ('TRIAL','ACTIVE','GRACE') AND (s."periodEnd" IS NULL OR s."periodEnd" > now()))`;

/** Same as LISTED_OFFER: on, not hidden by an admin, not a private chat copy. */
export const LISTED_OFFER_SQL = Prisma.sql`o."active" AND o."hiddenAt" IS NULL AND o."kind" <> 'CHAT'`;

const toMi = (m: number) => m / MILES_TO_METERS;
/** Distance shown to the app: whole miles, never below 1. */
export const roundMi = (m: number) => Math.max(1, Math.round(toMi(m)));
/** Map coordinates: 2 decimals (about 1 km). Exact points never leave the server. */
export const roundCoord = (v: number | null) => (v == null ? null : Math.round(v * 100) / 100);
/** Locked pins: 0.1 degree grid (about 11 km), coarse enough that no one can be found from it. */
export const snapCoord = (v: number | null) => (v == null ? null : Math.round(v * 10) / 10);

export { haversineMi };

async function getLimits(userId: string) {
  const [plus, free, plusMax] = await Promise.all([
    isPlus(userId),
    getBusinessRule<number>('FREE_MAX_RADIUS_MI'),
    getBusinessRule<number>('PLUS_MAX_RADIUS_MI'),
  ]);
  // PLUS_MAX_RADIUS_MI 0 (default) = Plus has no distance limit.
  return { plus, free, plusMax: plusMax > 0 ? plusMax : null };
}

async function getTeaserMax(): Promise<number> {
  return getBusinessRule<number>('TEASER_MAX_COUNT');
}

/**
 * A search centre far from the user's saved home point counts as "another city".
 * Free users get 402 for it. Plus users may look anywhere.
 */
async function assertCentreAllowed(
  userId: string,
  plus: boolean,
  free: number,
  lat: number,
  lng: number,
) {
  if (plus) return;
  const me = await prisma.user.findUnique({
    where: { id: userId },
    select: { lat: true, lng: true },
  });
  if (me?.lat == null || me?.lng == null) return;
  if (haversineMi(me.lat, me.lng, lat, lng) > free) throw new UpgradeRequiredError();
}

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Creators this viewer may see at all, at any distance. */
export const eligible = (viewerId: string): Prisma.Sql[] => [
    LIVE_SQL,
    Prisma.sql`u."deletedAt" IS NULL`,
    // Vacation mode (CRTR-09): hidden until the end date passes.
    Prisma.sql`(cp."vacationUntil" IS NULL OR cp."vacationUntil" <= now())`,
    Prisma.sql`u."id" <> ${viewerId}`,
    // Settings "Who can see your area": Nobody hides the creator; Booked shows them only to their clients.
    creatorVisibleSql(viewerId),
    Prisma.sql`NOT EXISTS (SELECT 1 FROM "blocks" b WHERE (b."blockerId" = ${viewerId} AND b."blockedId" = u."id") OR (b."blockerId" = u."id" AND b."blockedId" = ${viewerId}))`,
];

/** Remote offers count only when the viewer filters for them (ADR-0020). */
const formatOf = (q: RunQuery) => q.format ?? 'IN_PERSON';

function filters(q: RunQuery, viewerId: string, text?: string): Prisma.Sql[] {
  const f = eligible(viewerId);
  // Mode, goal, price and format must all hold for one active offer (not each for a different one).
  const offer: Prisma.Sql[] = [];
  if (q.mode) offer.push(Prisma.sql`o."mode" = ${q.mode}::"Mode"`);
  if (q.goal) offer.push(goalSql(q.goal));
  if (q.minPriceCents != null) offer.push(Prisma.sql`o."priceCents" >= ${q.minPriceCents}`);
  if (q.maxPriceCents != null) offer.push(Prisma.sql`o."priceCents" <= ${q.maxPriceCents}`);
  if (isRemote(q.format)) f.push(CREATOR_PLUS_SQL);
  if (offer.length || q.format) {
    offer.push(Prisma.sql`o."format" = ${formatOf(q)}::"OfferFormat"`);
    f.push(Prisma.sql`EXISTS (SELECT 1 FROM "offers" o WHERE o."creatorId" = cp."id" AND ${LISTED_OFFER_SQL} AND ${Prisma.join(offer, ' AND ')})`);
  }
  if (q.availableNow) f.push(ONLINE_SQL);
  if (q.minRating != null)
    f.push(Prisma.sql`cp."ratingCount" > 0 AND (cp."ratingSum"::float / cp."ratingCount") >= ${q.minRating}`);
  if (q.trustedOnly) f.push(Prisma.sql`cp."trusted" = true`);
  if (q.availableToday) {
    const day = DAY_KEYS[new Date().getUTCDay()];
    f.push(
      Prisma.sql`(${ONLINE_SQL} OR jsonb_array_length(CASE WHEN jsonb_typeof(cp."availability"->'weekly'->${day}) = 'array' THEN cp."availability"->'weekly'->${day} ELSE '[]'::jsonb END) > 0)`,
    );
  }
  if (q.genreIds?.length) f.push(genreIdsSql(q.genreIds));
  if (q.skills?.length) {
    // A skill word matches the creator's skills, or a genre the creator picked.
    const any = q.skills.map((sk) => {
      const like = `%${sk.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const genre = genreTextSql(sk);
      return Prisma.sql`(EXISTS (SELECT 1 FROM unnest(cp."skills") s WHERE s ILIKE ${like})${genre ? Prisma.sql` OR ${genre}` : Prisma.empty})`;
    });
    f.push(Prisma.sql`(${Prisma.join(any, ' OR ')})`);
  }
  if (text) {
    const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const genre = genreTextSql(text);
    f.push(
      Prisma.sql`(u."displayName" ILIKE ${like} OR u."handle" ILIKE ${like} OR cp."displayName" ILIKE ${like} OR EXISTS (SELECT 1 FROM unnest(cp."skills") s WHERE s ILIKE ${like})${genre ? Prisma.sql` OR ${genre}` : Prisma.empty})`,
    );
  }
  return f;
}

/** Featured: set by admin (agency creators), or Plus with a good rating. */
const FEATURED_SQL = Prisma.sql`(cp."featured" = true OR (cp."ratingCount" > 0 AND (cp."ratingSum"::float / cp."ratingCount") >= ${MIN_FEATURED_RATING}
        AND ${CREATOR_PLUS_SQL}))`;

const pointSql = (q: RunQuery) => Prisma.sql`ST_SetSRID(ST_MakePoint(${q.lng}, ${q.lat}), 4326)::geography`;

const columnsSql = (q: RunQuery) => Prisma.sql`u."id", cp."id" AS "creatorProfileId", COALESCE(cp."displayName", u."displayName") AS "displayName", u."handle", u."avatarUrl", u."blueCheck",
      cp."skills", ST_Distance(u."location", ${pointSql(q)}) AS "distanceM",
      ROUND(ST_Y(u."location"::geometry)::numeric, 2)::float AS "lat", ROUND(ST_X(u."location"::geometry)::numeric, 2)::float AS "lng",
      CASE WHEN cp."ratingCount" > 0 THEN cp."ratingSum"::float / cp."ratingCount" END AS "ratingAvg",
      cp."ratingCount", ${ONLINE_SQL} AS "online",
      ${FEATURED_SQL} AS "featured",
      (SELECT MIN(o."priceCents") FROM "offers" o WHERE o."creatorId" = cp."id" AND ${LISTED_OFFER_SQL} AND o."format" = ${formatOf(q)}::"OfferFormat") AS "fromPriceCents"`;

/**
 * Creators at any distance, nearest first. `<->` walks the location index outwards, so a page does not measure and sort
 * everyone; the count is separate and only for the first page. One row more than `limit` is read to see if there is a next page.
 */
async function nearest(q: RunQuery, viewerId: string, limit: number, skip: number, text?: string) {
  const where = Prisma.join([Prisma.sql`u."location" IS NOT NULL`, ...filters(q, viewerId, text)], ' AND ');
  const from = Prisma.sql`FROM "users" u JOIN "creator_profiles" cp ON cp."userId" = u."id" WHERE ${where}`;
  const [rows, count] = await Promise.all([
    prisma.$queryRaw<Row[]>(Prisma.sql`SELECT ${columnsSql(q)} ${from} ORDER BY u."location" <-> ${pointSql(q)}, u."id" LIMIT ${limit + 1} OFFSET ${skip}`),
    skip === 0 ? prisma.$queryRaw<{ n: bigint | number }[]>(Prisma.sql`SELECT COUNT(*) AS "n" ${from}`) : null,
  ]);
  return { rows: rows.slice(0, limit), total: count ? Number(count[0]?.n ?? 0) : null, hasMore: rows.length > limit };
}

/** Creators between minM and maxM metres (maxM null = no outer limit), featured first, then nearest. */
function ring(
  q: RunQuery,
  viewerId: string,
  minM: number,
  maxM: number | null,
  limit: number,
  text?: string,
  featuredOnly = false,
  skip = 0,
): Promise<Row[]> {
  const f = filters(q, viewerId, text);
  if (featuredOnly) f.push(FEATURED_SQL);
  const where = Prisma.join(f, ' AND ');
  const point = pointSql(q);
  const within = maxM == null ? Prisma.sql`TRUE` : Prisma.sql`ST_DWithin(u."location", ${point}, ${maxM})`;
  return prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT ${columnsSql(q)},
      COUNT(*) OVER() AS "total"
    FROM "users" u JOIN "creator_profiles" cp ON cp."userId" = u."id"
    WHERE u."location" IS NOT NULL
      AND ${within}
      AND ST_Distance(u."location", ${point}) > ${minM}
      AND ${where}
    ORDER BY "featured" DESC, "distanceM" ASC, u."id" ASC
    LIMIT ${limit} OFFSET ${skip}`);
}

/** SAFE-04: no flagged avatars in public results. */
async function hidePhotos<T extends { photoUrl: string | null }>(list: T[]): Promise<T[]> {
  const hidden = await hiddenUrls(list.map((c) => c.photoUrl));
  return hidden.size === 0 ? list : list.map((c) => (c.photoUrl && hidden.has(c.photoUrl) ? { ...c, photoUrl: null } : c));
}

function toCreator(r: Row) {
  return {
    id: r.id,
    creatorProfileId: r.creatorProfileId,
    name: r.displayName,
    handle: r.handle,
    photoUrl: r.avatarUrl,
    // Shield in lists: the creator holds the verified badge.
    verified: r.blueCheck === true,
    skills: r.skills ?? [],
    distanceMi: roundMi(r.distanceM),
    lat: roundCoord(r.lat),
    lng: roundCoord(r.lng),
    rating: r.ratingAvg == null ? null : Math.round(r.ratingAvg * 10) / 10,
    ratingCount: r.ratingCount,
    availableNow: r.online,
    fromPriceCents: r.fromPriceCents,
    featured: r.featured, // app shows the "Featured" label
  };
}

/** Teaser: no id, name, photo or handle. Only role, rounded distance, a blur flag and a coarse map point. */
export function toTeaser(r: Row): Teaser {
  return {
    locked: true,
    blurredPhoto: true,
    role: r.skills?.[0] ?? 'Creator',
    distanceMi: roundMi(r.distanceM),
    lat: snapCoord(r.lat),
    lng: snapCoord(r.lng),
  };
}

/**
 * True only when there is no eligible live creator at any distance (the viewer not counted).
 * Creators beyond the search radius mean false: free users see them as teasers (ADR-0014).
 */
async function isEmptyCity(userId: string, rows: Row[]): Promise<boolean> {
  if (rows.length > 0) return false;
  const res = await prisma.$queryRaw<{ n: bigint | number }[]>(Prisma.sql`
    SELECT COUNT(*) AS "n" FROM (SELECT 1 FROM "users" u JOIN "creator_profiles" cp ON cp."userId" = u."id"
    WHERE u."location" IS NOT NULL
      AND ${LIVE_SQL} AND u."deletedAt" IS NULL AND u."id" <> ${userId}
      AND (cp."vacationUntil" IS NULL OR cp."vacationUntil" <= now())
      AND u."mapVisibility" <> 'NOBODY'
    LIMIT 1) x`);
  return Number(res?.[0]?.n ?? 0) === 0;
}

async function run(userId: string, q: RunQuery, text?: string) {
  const { plus, free, plusMax } = await getLimits(userId);
  await assertCentreAllowed(userId, plus, free, q.lat, q.lng);

  const cap = plus ? plusMax : free; // null = no limit
  const given = q.maxDistance ?? q.radiusMi;
  // Anywhere is not a distance, so the Plus cap on distances does not count for it.
  const radius = plus && q.anywhere && given == null ? null : Math.min(given ?? free, cap ?? Infinity);
  const limit = q.limit ?? DEFAULT_PAGE_LIMIT;
  const page = q.page ?? 1;
  const skip = (page - 1) * limit;

  const inRing = async (miles: number) => {
    const found = await ring(q, userId, -1, miles * MILES_TO_METERS, limit, text, false, skip);
    const all = found.length ? Number(found[0].total) : skip === 0 ? 0 : null;
    return { rows: found, total: all, hasMore: all != null && skip + found.length < all };
  };
  const { rows, total, hasMore } = radius == null ? await nearest(q, userId, limit, skip, text) : await inRing(radius);
  const result: {
    creators: ReturnType<typeof toCreator>[];
    teasers: Teaser[];
    teaserCount: number;
    radiusMi: number | null;
    plus: boolean;
    emptyCity?: boolean;
    page: number;
    /** Everyone found, on all pages. Null on a later page that did not count. */
    total: number | null;
    hasMore: boolean;
  } = { creators: await hidePhotos(rows.map(toCreator)), teasers: [], teaserCount: 0, radiusMi: radius, plus, page, total, hasMore };
  // Remote prices are for Plus members, as in GET /creators/remote.
  if (!plus && isRemote(q.format)) result.creators = result.creators.map((c) => ({ ...c, fromPriceCents: null }));
  // The rest is about the whole search, so it comes with the first page only.
  if (page > 1) return result;
  if (!text) result.emptyCity = await isEmptyCity(userId, rows);

  if (!plus) {
    const teaserMax = await getTeaserMax();
    // Free users see everything beyond the free radius as locked teasers, at any distance.
    const locked = await ring(q, userId, free * MILES_TO_METERS, null, teaserMax, text);
    result.teasers = locked.map(toTeaser);
    result.teaserCount = locked.length ? Number(locked[0].total) : 0;
  }
  return result;
}

const creators = (userId: string, q: CreatorsQuery) => run(userId, q);

/**
 * Home "Featured" row: featured creators only, nearest first. Free users get the ones inside
 * the free radius; featured creators farther out come back as locked teasers.
 */
async function featured(userId: string, q: CreatorsQuery) {
  const { plus, free, plusMax } = await getLimits(userId);
  await assertCentreAllowed(userId, plus, free, q.lat, q.lng);
  const limit = q.limit ?? DEFAULT_PAGE_LIMIT;
  const maxMi = plus ? plusMax : free;
  const rows = await ring(q, userId, -1, maxMi == null ? null : maxMi * MILES_TO_METERS, limit, undefined, true);
  const result = { creators: await hidePhotos(rows.map(toCreator)), teasers: [] as Teaser[], teaserCount: 0, plus };
  if (!plus) {
    const locked = await ring(q, userId, free * MILES_TO_METERS, null, await getTeaserMax(), undefined, true);
    result.teasers = locked.map(toTeaser);
    result.teaserCount = locked.length ? Number(locked[0].total) : 0;
  }
  return result;
}
const search = (userId: string, q: CreatorsQuery & { q: string }) => run(userId, q, q.q);

/** Full creator profile. Others see it only while the creator is live; the creator always sees their own. Free users: 402 when the creator is beyond the free radius. */
async function getCreator(viewerId: string, creatorUserId: string) {
  const [plus, free, mine] = await Promise.all([isPlus(viewerId), getBusinessRule<number>('FREE_MAX_RADIUS_MI'), youBlocked(viewerId, creatorUserId)]);
  // Also while a booking between them is open: nothing new can be started from this page.
  if (mine) throw mine;

  const blocked = await hiddenByBlock(viewerId, creatorUserId);
  const user = blocked
    ? null
    : await prisma.user.findFirst({
        where: {
          id: creatorUserId,
          deletedAt: null,
          creator: viewerId === creatorUserId ? { isNot: null } : { is: LIVE_WHERE },
        },
        select: {
          id: true, handle: true, displayName: true, avatarUrl: true, blueCheck: true, lat: true, lng: true, mapVisibility: true,
          creator: {
            select: {
              id: true, displayName: true, bio: true, city: true, skills: true, languages: true, profileStyle: true, level: true, online: true, availableUntil: true,
              genres: GENRE_LINKS_SELECT,
              gearCamera: true, gearCameras: true, gearCameraOther: true, gearModel: true, gear: true,
              ratingSum: true, ratingCount: true, completedCount: true, trusted: true,
              offers: {
                where: LISTED_OFFER,
                orderBy: { priceCents: 'asc' },
                select: { id: true, kind: true, title: true, description: true, format: true, mode: true, durationMin: true, priceCents: true, currency: true },
              },
            },
          },
        },
      });
  if (!user || !user.creator) throw new AppError(404, 'Creator not found');

  let miles: number | null = null;
  // City-level point for the map behind the profile: the same 0.1 degree grid (about 11 km) as locked pins, never the saved point.
  const showArea = user.lat != null && user.lng != null && (viewerId === user.id || (await areaVisible(viewerId, user.id, user.mapVisibility)));
  // A creator hidden from this viewer's map shows no distance either. Free radius checks need the area, so they skip too.
  if (viewerId !== user.id && showArea) {
    const me = await prisma.user.findUnique({ where: { id: viewerId }, select: { lat: true, lng: true } });
    if (me?.lat != null && me?.lng != null && user.lat != null && user.lng != null) {
      miles = haversineMi(me.lat, me.lng, user.lat, user.lng);
      if (!plus && miles > free) throw new UpgradeRequiredError();
    }
  }

  const c = user.creator;
  return {
    id: user.id,
    creatorProfileId: c.id,
    name: c.displayName,
    handle: user.handle,
    photoUrl: viewerId === user.id ? user.avatarUrl : await visibleUrl(user.avatarUrl),
    bio: c.bio,
    city: c.city,
    // Whole miles only, same as in the lists. The creator's point never leaves the server.
    distanceMi: miles == null ? null : roundMi(miles * MILES_TO_METERS),
    area: showArea ? { lat: snapCoord(user.lat), lng: snapCoord(user.lng) } : null,
    blueCheck: user.blueCheck,
    languages: c.languages,
    profileStyle: c.profileStyle,
    skills: c.skills,
    genres: tagsOf(c.genres),
    level: c.level,
    gearCamera: c.gearCamera,
    gearCameras: c.gearCameras,
    gearCameraOther: c.gearCameraOther,
    gearModel: c.gearModel,
    gear: c.gear,
    availableNow: isAvailableNow(c),
    rating: c.ratingCount > 0 ? Math.round((c.ratingSum / c.ratingCount) * 10) / 10 : null,
    ratingCount: c.ratingCount,
    completedCount: c.completedCount,
    trusted: c.trusted,
    offers: await offersFor(viewerId, user.id, c.offers, plus),
  };
}

/**
 * Free start slots on one day: weekly hours minus the creator's active bookings and Studio events. Only for a live creator,
 * except for the creator and for a client with an open booking, who may need to move it.
 */
async function getAvailability(creatorUserId: string, date: string, now = new Date(), viewerId?: string) {
  const creator = await prisma.creatorProfile.findFirst({
    where: {
      userId: creatorUserId,
      user: { deletedAt: null },
      OR: [
        LIVE_WHERE,
        ...(viewerId ? [{ userId: viewerId }, { status: 'APPROVED' as const, bookings: { some: { clientId: viewerId, status: { in: ACTIVE_STATUSES } } } }] : []),
      ],
    },
    select: { id: true, availability: true, vacationUntil: true },
  });
  // An accepted booking between them can still be moved.
  if (!creator || (viewerId && (await hiddenByBlock(viewerId, creatorUserId)))) throw new AppError(404, 'Creator not found');
  // Null when there is no time off, or when it is over.
  const vacationUntil = creator.vacationUntil && creator.vacationUntil > now ? creator.vacationUntil : null;
  if (vacationUntil) return { date, timezone: weeklyWindows(creator.availability, date).timezone, slots: [] as string[], vacationUntil };
  const { timezone, windows } = weeklyWindows(creator.availability, date);
  const dayStart = zonedToUtc(date, 0, timezone);
  const dayEnd = zonedToUtc(date, 24 * 60, timezone);
  const booked = await prisma.booking.findMany({
    where: {
      creatorId: creator.id,
      status: { in: ACTIVE_STATUSES },
      startsAt: { gte: new Date(dayStart.getTime() - 12 * 3600_000), lt: dayEnd },
      // An unfinished chat offer payment takes no slot.
      OR: [{ chatOfferId: null }, { acceptedAt: { not: null } }],
    },
    select: { startsAt: true, durationMin: true },
  });
  const busy = [...booked.map((b) => [b.startsAt.getTime(), b.startsAt.getTime() + b.durationMin * 60_000]), ...(await studioTimes(prisma, creator.id, dayStart, dayEnd))];
  return { date, timezone, slots: freeSlots(windows, date, timezone, busy, now), vacationUntil };
}

async function listCities() {
  return prisma.city.findMany({ where: { active: true }, orderBy: { name: 'asc' } });
}

export const DiscoveryService = { creators, featured, search, run, getCreator, listCities, getAvailability };
