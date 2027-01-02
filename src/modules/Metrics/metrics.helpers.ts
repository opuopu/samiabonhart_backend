import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { CANCEL_TIER_BUCKET, METRICS_DEFAULT_DAYS, METRICS_MAX_DAYS, METRICS_TOP_CITIES, SIGNUP_ROLES, SIGNUP_SOURCES } from './metrics.constant';

const DAY_MS = 86_400_000;

export type TRange = { from: Date; to: Date };

/** Default: the last METRICS_DEFAULT_DAYS up to now. `to` is exclusive. */
export function parseRange(q: { from?: Date; to?: Date }, now = new Date()): TRange {
  const to = q.to ?? now;
  const from = q.from ?? new Date(to.getTime() - METRICS_DEFAULT_DAYS * DAY_MS);
  if (from >= to) throw new AppError(httpStatus.BAD_REQUEST, '`from` must be before `to`.');
  if (to.getTime() - from.getTime() > METRICS_MAX_DAYS * DAY_MS) {
    throw new AppError(httpStatus.BAD_REQUEST, `The period can be at most ${METRICS_MAX_DAYS} days.`);
  }
  return { from, to };
}

/** n / d rounded to 4 places; null when there is nothing to divide by. */
export const ratio = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 10_000) / 10_000 : null);

/** Raw numbers as the queries return them. Money in integer cents. */
export type TRawMetrics = {
  signupsByRole: { role: string; n: number }[];
  signupsByCity: { city: string | null; n: number }[];
  verification: { started: number; verified: number };
  medianHoursToFirstBooking: number | null;
  bookings: { created: number; resolved: number; completed: number };
  repeat: { clients: number; repeatClients: number };
  money: { gmvCents: number; platformFeeCents: number };
  cancels: { tier: string; n: number }[];
  disputes: number;
  plusTrialStarts: number;
  plusTrialConversions: number;
  studioTrialStarts: number;
  studioTrialConversions: number;
  plusMembers: number;
  studioMembers: number;
  lockedProfileTaps: number;
  meetupRsvps: number;
  bookingsWithin14DaysOfMeetup: number;
  offAppReports: number;
  signupsBySource: { source: string; n: number }[];
  approvedCreatorsByCity: { city: string | null; n: number }[];
  firstBookings: number;
  repeatBookings: number;
  discounts: { referralDiscountCents: number; referralReturnCents: number; promoCents: number };
};

export function buildMetrics(range: TRange, raw: TRawMetrics) {
  const byRole = Object.fromEntries(SIGNUP_ROLES.map((r) => [r, 0])) as Record<(typeof SIGNUP_ROLES)[number], number>;
  for (const r of raw.signupsByRole) if (r.role in byRole) byRole[r.role as keyof typeof byRole] += Number(r.n);

  const bySource = Object.fromEntries(SIGNUP_SOURCES.map((s) => [s, 0])) as Record<(typeof SIGNUP_SOURCES)[number], number>;
  for (const r of raw.signupsBySource) if (r.source in bySource) bySource[r.source as keyof typeof bySource] += Number(r.n);

  const cancels = { free: 0, credit: 0, late: 0, noShow: 0, creator: 0, total: 0 };
  for (const c of raw.cancels) {
    const bucket = CANCEL_TIER_BUCKET[c.tier];
    if (!bucket) continue;
    cancels[bucket] += Number(c.n);
    cancels.total += Number(c.n);
  }

  const { gmvCents, platformFeeCents } = raw.money;
  const disputeRate = ratio(raw.disputes * 100, raw.bookings.created);
  return {
    period: { from: range.from.toISOString(), to: range.to.toISOString() },
    signupsByRole: { ...byRole, total: byRole.CLIENT + byRole.CREATOR + byRole.BOTH },
    signupsByCity: [...raw.signupsByCity]
      .sort((a, b) => Number(b.n) - Number(a.n))
      .slice(0, METRICS_TOP_CITIES)
      .map((c) => ({ city: c.city, count: Number(c.n) })),
    creatorVerificationCompletion: { ...raw.verification, rate: ratio(raw.verification.verified, raw.verification.started) },
    medianHoursToFirstBooking: raw.medianHoursToFirstBooking == null ? null : Math.round(raw.medianHoursToFirstBooking * 10) / 10,
    bookingCompletionRate: { completed: raw.bookings.completed, resolved: raw.bookings.resolved, rate: ratio(raw.bookings.completed, raw.bookings.resolved) },
    repeatBookingRate: { repeatClients: raw.repeat.repeatClients, clients: raw.repeat.clients, rate: ratio(raw.repeat.repeatClients, raw.repeat.clients) },
    takeRate: { gmvCents, platformFeeCents, rate: ratio(platformFeeCents, gmvCents) },
    cancellationsByTier: cancels,
    disputesPer100Bookings: { disputes: raw.disputes, bookings: raw.bookings.created, rate: disputeRate == null ? null : Math.round(disputeRate * 100) / 100 },
    plusTrialStarts: raw.plusTrialStarts,
    plusTrialConversions: raw.plusTrialConversions,
    studioTrialStarts: raw.studioTrialStarts,
    studioTrialConversions: raw.studioTrialConversions,
    /** Right now, not for the period. */
    plusMembers: raw.plusMembers,
    studioMembers: raw.studioMembers,
    lockedProfileTaps: raw.lockedProfileTaps,
    meetupRsvps: raw.meetupRsvps,
    bookingsWithin14DaysOfMeetup: raw.bookingsWithin14DaysOfMeetup,
    offAppReports: raw.offAppReports,
    signupsBySource: bySource,
    approvedCreatorsByCity: raw.approvedCreatorsByCity.map((c) => ({ city: c.city, count: Number(c.n) })),
    firstBookings: raw.firstBookings,
    repeatBookings: raw.repeatBookings,
    discountsGiven: {
      referralCents: raw.discounts.referralDiscountCents - raw.discounts.referralReturnCents,
      promoCents: raw.discounts.promoCents,
    },
  };
}

export type TMetrics = ReturnType<typeof buildMetrics>;
