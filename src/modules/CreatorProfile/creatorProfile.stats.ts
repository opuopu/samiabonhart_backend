import { isIdVerified } from '../../lib/idVerified';
import { prisma } from '../../lib/prisma';
import { SEEN_BY_CREATOR } from '../Booking/booking.constant';
import { cancelRateOf, loadTrustedRules } from '../Trusted/trusted.service';
import { responseMinutes } from './creatorProfile.response';
import { getOwnCreator } from './creatorProfile.service';

const DAY = 86_400_000;

/** Creator dashboard numbers. Money in cents; thresholds come from BusinessRule. */
export async function getCreatorStats(userId: string, now = new Date()) {
  const c = await getOwnCreator(userId);
  const since7 = new Date(now.getTime() - 7 * DAY);
  const since30 = new Date(now.getTime() - 30 * DAY);
  const released = (since: Date) =>
    prisma.booking.aggregate({
      where: { creatorId: c.id, status: 'RELEASED', releasedAt: { gte: since } },
      _sum: { creatorCents: true },
    });
  const [views7, views30, requests7, requests30, decided30, accepted30, earn7, earn30, rules, user, answerMinutes] = await Promise.all([
    prisma.profileView.count({ where: { viewedId: userId, at: { gte: since7 } } }),
    prisma.profileView.count({ where: { viewedId: userId, at: { gte: since30 } } }),
    prisma.booking.count({ where: { creatorId: c.id, createdAt: { gte: since7 }, ...SEEN_BY_CREATOR } }),
    prisma.booking.count({ where: { creatorId: c.id, createdAt: { gte: since30 }, ...SEEN_BY_CREATOR } }),
    prisma.booking.count({ where: { creatorId: c.id, createdAt: { gte: since30 }, status: { notIn: ['REQUESTED', 'EXPIRED', 'TAKEN'] }, ...SEEN_BY_CREATOR } }), // expired and taken never count (ADR-0019)
    prisma.booking.count({ where: { creatorId: c.id, createdAt: { gte: since30 }, acceptedAt: { not: null } } }),
    released(since7),
    released(since30),
    loadTrustedRules(),
    prisma.user.findUnique({ where: { id: userId }, select: { idStatus: true, blueCheck: true } }),
    responseMinutes(c, now),
  ]);
  const rating = c.ratingCount > 0 ? Math.round((c.ratingSum / c.ratingCount) * 10) / 10 : null;
  return {
    profileViews: { last7Days: views7, last30Days: views30 },
    requests: { last7Days: requests7, last30Days: requests30 },
    acceptRate: decided30 > 0 ? Math.round((accepted30 / decided30) * 100) / 100 : null, // last 30 days, 0..1
    responseMinutes: answerMinutes,
    bookingsReleased: c.completedCount,
    earningsCents: { last7Days: earn7._sum.creatorCents ?? 0, last30Days: earn30._sum.creatorCents ?? 0 },
    rating,
    ratingCount: c.ratingCount,
    trusted: c.trusted,
    trustedProgress: {
      bookings: { current: c.completedCount, target: rules.minBookings },
      clients: { current: c.uniqueClients, target: rules.minClients },
      rating: { current: rating, target: rules.minRating },
      verified: { current: isIdVerified(user), required: rules.requiresVerified },
      cancelRate: cancelRateOf(c),
      maxCancelRate: rules.maxCancelRate,
    },
  };
}
