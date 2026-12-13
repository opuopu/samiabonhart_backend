import { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { ANALYTICS_KIND } from '../Analytics/analytics.constant';
import { MEETUP_BOOKING_WINDOW_DAYS, METRICS_TOP_CITIES } from './metrics.constant';
import { buildMetrics, parseRange, TRawMetrics } from './metrics.helpers';

const n = (v: unknown) => Number(v ?? 0);

/** Admin product metrics for [from, to) (ADR-0016). A few grouped SQL reads; nothing is stored. */
export async function getMetrics(q: { from?: Date; to?: Date }, now = new Date()) {
  const range = parseRange(q, now);
  const { from, to } = range;
  const inRange = (col: Prisma.Sql) => Prisma.sql`${col} >= ${from} AND ${col} < ${to}`;

  const [roles, cities, median, cancels, scalars] = await Promise.all([
    prisma.$queryRaw<{ role: string; n: number }[]>`
      SELECT "role"::text AS "role", COUNT(*)::int AS "n" FROM "users"
      WHERE ${inRange(Prisma.sql`"createdAt"`)} AND "role" <> 'ADMIN' GROUP BY "role"`,
    prisma.$queryRaw<{ city: string | null; n: number }[]>`
      SELECT COALESCE(cp."city", u."homeCity") AS "city", COUNT(*)::int AS "n"
      FROM "users" u LEFT JOIN "creator_profiles" cp ON cp."userId" = u."id"
      WHERE ${inRange(Prisma.sql`u."createdAt"`)} AND u."role" <> 'ADMIN'
      GROUP BY 1 ORDER BY "n" DESC, "city" ASC NULLS LAST LIMIT ${METRICS_TOP_CITIES}`,
    prisma.$queryRaw<{ median: number | null }[]>`
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (f."first" - f."signup")) / 3600) AS "median"
      FROM (
        SELECT u."createdAt" AS "signup", MIN(b."createdAt") AS "first"
        FROM "users" u JOIN "bookings" b ON b."clientId" = u."id"
        WHERE ${inRange(Prisma.sql`u."createdAt"`)}
        GROUP BY u."id", u."createdAt"
      ) f`,
    prisma.$queryRaw<{ tier: string; n: number }[]>`
      SELECT "cancelTier"::text AS "tier", COUNT(*)::int AS "n" FROM "bookings"
      WHERE "cancelTier" IS NOT NULL AND "status" IN ('CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR')
        AND ${inRange(Prisma.sql`"cancelledAt"`)}
      GROUP BY "cancelTier"`,
    prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT
        (SELECT COUNT(*) FROM "creator_profiles" WHERE ${inRange(Prisma.sql`"createdAt"`)} AND "idStatus" <> 'NONE')::int AS "verStarted",
        (SELECT COUNT(*) FROM "creator_profiles" WHERE ${inRange(Prisma.sql`"createdAt"`)} AND "idStatus" = 'VERIFIED')::int AS "verDone",
        (SELECT COUNT(*) FROM "bookings" WHERE ${inRange(Prisma.sql`"createdAt"`)})::int AS "created",
        (SELECT COUNT(*) FROM "bookings" WHERE ${inRange(Prisma.sql`"createdAt"`)}
          AND "status" IN ('DELIVERED', 'RELEASED', 'DECLINED', 'EXPIRED', 'CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR', 'REFUNDED'))::int AS "resolved",
        (SELECT COUNT(*) FROM "bookings" WHERE ${inRange(Prisma.sql`"createdAt"`)} AND "status" IN ('DELIVERED', 'RELEASED'))::int AS "completed",
        (SELECT COUNT(*) FROM (SELECT 1 FROM "bookings" WHERE "status" = 'RELEASED' AND ${inRange(Prisma.sql`"releasedAt"`)} GROUP BY "clientId") c)::int AS "clients",
        (SELECT COUNT(*) FROM (SELECT 1 FROM "bookings" WHERE "status" = 'RELEASED' AND ${inRange(Prisma.sql`"releasedAt"`)} GROUP BY "clientId" HAVING COUNT(*) >= 2) c)::int AS "repeatClients",
        (SELECT COALESCE(SUM("priceCents"), 0) FROM "bookings" WHERE "status" = 'RELEASED' AND ${inRange(Prisma.sql`"releasedAt"`)})::bigint AS "gmvCents",
        (SELECT COALESCE(SUM("platformFeeCents"), 0) FROM "bookings" WHERE "status" = 'RELEASED' AND ${inRange(Prisma.sql`"releasedAt"`)})::bigint AS "platformFeeCents",
        (SELECT COUNT(DISTINCT "bookingId") FROM "booking_events" WHERE "to" = 'DISPUTED' AND ${inRange(Prisma.sql`"at"`)})::int AS "disputes",
        (SELECT COUNT(*) FROM "subscriptions" WHERE ${inRange(Prisma.sql`"trialStartedAt"`)})::int AS "trialStarts",
        (SELECT COUNT(*) FROM "subscriptions" WHERE ${inRange(Prisma.sql`"trialConvertedAt"`)})::int AS "trialConversions",
        (SELECT COUNT(*) FROM "analytics_events" WHERE "kind" = ${ANALYTICS_KIND.lockedTap} AND ${inRange(Prisma.sql`"createdAt"`)})::int AS "lockedTaps",
        (SELECT COUNT(*) FROM "meetup_rsvps" WHERE "paymentStatus" IN ('FREE', 'PAID') AND ${inRange(Prisma.sql`"createdAt"`)})::int AS "meetupRsvps",
        (SELECT COUNT(*) FROM "bookings" b WHERE ${inRange(Prisma.sql`b."createdAt"`)} AND EXISTS (
          SELECT 1 FROM "meetup_rsvps" r WHERE r."userId" = b."clientId" AND r."paymentStatus" IN ('FREE', 'PAID')
            AND r."createdAt" <= b."createdAt" AND r."createdAt" >= b."createdAt" - make_interval(days => ${MEETUP_BOOKING_WINDOW_DAYS}::int)
        ))::int AS "afterMeetup",
        (SELECT COUNT(*) FROM "reports" WHERE "reason" = 'ASKED_OFF_APP' AND ${inRange(Prisma.sql`"createdAt"`)})::int AS "offApp"`,
  ]);

  const s = scalars[0] ?? {};
  const raw: TRawMetrics = {
    signupsByRole: roles,
    signupsByCity: cities,
    verification: { started: n(s.verStarted), verified: n(s.verDone) },
    medianHoursToFirstBooking: median[0]?.median == null ? null : Number(median[0].median),
    bookings: { created: n(s.created), resolved: n(s.resolved), completed: n(s.completed) },
    repeat: { clients: n(s.clients), repeatClients: n(s.repeatClients) },
    money: { gmvCents: n(s.gmvCents), platformFeeCents: n(s.platformFeeCents) },
    cancels,
    disputes: n(s.disputes),
    plusTrialStarts: n(s.trialStarts),
    plusTrialConversions: n(s.trialConversions),
    lockedProfileTaps: n(s.lockedTaps),
    meetupRsvps: n(s.meetupRsvps),
    bookingsWithin14DaysOfMeetup: n(s.afterMeetup),
    offAppReports: n(s.offApp),
  };
  return buildMetrics(range, raw);
}

export const MetricsService = { getMetrics };
