import { prisma } from '../../lib/prisma';
import { ruleNumber, ruleValue } from '../../lib/ruleNumber';
import { needsGear } from '../CreatorProfile/creatorProfile.constant';
import { activeGenreCountForUser } from '../Genre/genre.links';
import { portfolioMin, readinessOf } from './creatorSetup.readiness';

/**
 * "Finish setup to get booked" checklist (VER-04, ADR-0014):
 * profile, photo, bio, genres, portfolio, ID, payout.
 */
const getChecklist = async (userId: string) => {
  const [user, profile, min, genreCount] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { idStatus: true, blueCheck: true, avatarUrl: true, lat: true, lng: true } }),
    prisma.creatorProfile.findUnique({
      where: { userId },
      select: { displayName: true, city: true, bio: true, payoutReady: true, status: true, gearCamera: true, _count: { select: { portfolio: true } } },
    }),
    portfolioMin(),
    activeGenreCountForUser(userId),
  ]);

  // Setup step 1 (name and city). Skills and availability are edited later, so they are not needed here.
  // The place needs coordinates, not only a city name: search works on the saved point.
  const profileDone = Boolean(profile && profile.displayName.trim() && profile.city && user?.lat != null && user?.lng != null);
  const r = readinessOf(
    {
      avatarUrl: user?.avatarUrl,
      bio: profile?.bio,
      portfolioCount: profile?._count?.portfolio ?? 0,
      idStatus: user?.idStatus,
      blueCheck: user?.blueCheck,
      payoutReady: profile?.payoutReady,
    },
    min,
  );

  return {
    items: [
      { key: 'profile', done: profileDone },
      { key: 'photo', done: r.photo },
      { key: 'bio', done: r.bio, optional: true },
      { key: 'genres', done: genreCount > 0 },
      { key: 'portfolio', done: r.portfolioCount >= r.portfolioMin, count: r.portfolioCount, min: r.portfolioMin },
      { key: 'id', done: r.id, idStatus: user?.idStatus ?? 'NONE' },
      { key: 'payout', done: r.payout },
    ],
    // Everything needed to get booked, so ID and payouts too.
    // Creators approved before genres existed stay approved; the app asks them to add one.
    done: profileDone && r.ready && r.id && r.payout && genreCount > 0,
    // Not part of `done`: live creators without a camera are asked to add it.
    needsGear: needsGear(profile),
  };
};

const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);

/** Defaults for the creator "earnings goal" calculator (T-059). The sums are done in the app. */
const getEarningsGoal = async (userId: string) => {
  const [feeRate, rateMin, rateMaxRaw, rateFallback, bookingsDefault, bookingsMaxRaw, note, offer] = await Promise.all([
    ruleNumber('PLATFORM_FEE_RATE'),
    ruleNumber('MIN_OFFER_PRICE_CENTS'),
    ruleNumber('EARNINGS_GOAL_RATE_MAX_CENTS'),
    ruleNumber('EARNINGS_GOAL_RATE_DEFAULT_CENTS'),
    ruleNumber('EARNINGS_GOAL_BOOKINGS_DEFAULT'),
    ruleNumber('EARNINGS_GOAL_BOOKINGS_MAX'),
    ruleValue<string>('EARNINGS_GOAL_NOTE'),
    prisma.offer.findFirst({
      where: { active: true, kind: { not: 'CHAT' }, creator: { userId } },
      orderBy: { priceCents: 'desc' },
      select: { priceCents: true },
    }),
  ]);

  const rateMax = Math.max(rateMaxRaw, rateMin);
  const bookingsMax = Math.max(0, Math.round(bookingsMaxRaw));
  return {
    creatorSharePercent: Math.round((1 - feeRate) * 100),
    rateMinCents: rateMin,
    rateMaxCents: rateMax,
    rateStepCents: 500,
    rateDefaultCents: clamp(offer?.priceCents ?? rateFallback, rateMin, rateMax),
    bookingsDefault: clamp(Math.round(bookingsDefault), 0, bookingsMax),
    bookingsMax,
    note,
  };
};

export const CreatorSetupService = { getChecklist, getEarningsGoal };
