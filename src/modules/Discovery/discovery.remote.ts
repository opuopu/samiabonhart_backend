import { Prisma } from '../../../generated/prisma/client';
import { parsePage } from '../../lib/pagination';
import { isPlus } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { hiddenUrls } from '../Moderation/moderation.service';
import { CREATOR_PLUS_SQL, eligible, LISTED_OFFER_SQL, roundMi } from './discovery.service';
import type { RemoteQuery } from './discovery.validation';

type Row = {
  id: string;
  displayName: string;
  handle: string;
  avatarUrl: string | null;
  blueCheck: boolean;
  skills: string[] | null;
  city: string | null;
  distanceM: number | null;
  ratingAvg: number | null;
  formats: string[];
  fromPriceCents: number;
  total: bigint | number;
};

/** GET /creators/remote (ADR-0020): Plus creators with a video or audio offer, at any distance. */
export async function remoteCreators(viewerId: string, q: RemoteQuery) {
  const page = parsePage({ page: q.page });
  const plus = await isPlus(viewerId);
  const asked = q.format ? Prisma.sql`o."format" = ${q.format}::"OfferFormat"` : Prisma.sql`TRUE`;
  const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT u."id", COALESCE(cp."displayName", u."displayName") AS "displayName", u."handle", u."avatarUrl", u."blueCheck", cp."skills", cp."city",
      ST_Distance(u."location", (SELECT v."location" FROM "users" v WHERE v."id" = ${viewerId})) AS "distanceM",
      CASE WHEN cp."ratingCount" > 0 THEN cp."ratingSum"::float / cp."ratingCount" END AS "ratingAvg",
      r."formats", r."fromPriceCents",
      COUNT(*) OVER() AS "total"
    FROM "users" u JOIN "creator_profiles" cp ON cp."userId" = u."id"
    JOIN LATERAL (
      SELECT array_agg(DISTINCT o."format"::text) AS "formats", MIN(o."priceCents") FILTER (WHERE ${asked}) AS "fromPriceCents"
      FROM "offers" o WHERE o."creatorId" = cp."id" AND ${LISTED_OFFER_SQL} AND o."format" <> 'IN_PERSON'
    ) r ON r."fromPriceCents" IS NOT NULL
    WHERE ${Prisma.join([...eligible(viewerId), CREATOR_PLUS_SQL], ' AND ')}
    ORDER BY "ratingAvg" DESC NULLS LAST, r."fromPriceCents" ASC, u."id" ASC
    LIMIT ${page.limit} OFFSET ${page.skip}`);
  const hidden = await hiddenUrls(rows.map((r) => r.avatarUrl));
  return {
    page,
    total: rows.length ? Number(rows[0].total) : 0,
    rows: rows.map((r) => ({
      id: r.id,
      displayName: r.displayName,
      handle: r.handle,
      avatarUrl: r.avatarUrl && !hidden.has(r.avatarUrl) ? r.avatarUrl : null,
      verified: r.blueCheck === true,
      headline: r.skills?.slice(0, 3).join(', ') || null,
      city: r.city,
      distanceMi: r.distanceM == null ? null : roundMi(r.distanceM),
      rating: r.ratingAvg == null ? null : Math.round(r.ratingAvg * 10) / 10,
      formats: r.formats,
      fromPriceCents: plus ? r.fromPriceCents : null,
      locked: !plus,
    })),
  };
}
