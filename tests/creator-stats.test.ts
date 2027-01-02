import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(async () => ({ idStatus: 'VERIFIED', blueCheck: true })) },
  creatorProfile: { findUnique: vi.fn() },
  profileView: { count: vi.fn() },
  booking: { count: vi.fn(), aggregate: vi.fn() },
  bookingEvent: { findMany: vi.fn() },
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/modules/Trusted/trusted.service', async (actual) => ({
  ...(await actual<object>()),
  loadTrustedRules: vi.fn(async () => ({ minBookings: 20, minClients: 10, minRating: 4.5, maxCancelRate: 0.05, requiresVerified: true })),
}));

import { getCreatorStats } from '../src/modules/CreatorProfile/creatorProfile.stats';

const NOW = new Date('2027-01-02T12:00:00Z');
/** Answers that took so many minutes. */
const answers = (...minutes: number[]) =>
  db.bookingEvent.findMany.mockResolvedValue(minutes.map((m) => ({ at: NOW, booking: { requestedAt: new Date(NOW.getTime() - m * 60_000), createdAt: new Date(0) } })));

beforeEach(() => {
  vi.clearAllMocks();
  answers();
  db.creatorProfile.findUnique.mockResolvedValue({
    id: 'c1', userId: 'u1', completedCount: 12, uniqueClients: 7, cancelCount: 3, ratingSum: 46, ratingCount: 10, idStatus: 'VERIFIED', trusted: false,
  });
  db.profileView.count.mockResolvedValueOnce(5).mockResolvedValueOnce(20);
  // requests7, requests30, decided30, accepted30
  db.booking.count.mockResolvedValueOnce(2).mockResolvedValueOnce(8).mockResolvedValueOnce(4).mockResolvedValueOnce(3);
  db.booking.aggregate.mockResolvedValueOnce({ _sum: { creatorCents: 9000 } }).mockResolvedValueOnce({ _sum: { creatorCents: null } });
});

describe('GET /creator/me/stats', () => {
  it('builds the dashboard with Trusted targets from rules', async () => {
    const s = await getCreatorStats('u1');
    expect(s.profileViews).toEqual({ last7Days: 5, last30Days: 20 });
    expect(s.requests).toEqual({ last7Days: 2, last30Days: 8 });
    expect(s.acceptRate).toBe(0.75);
    expect(s.earningsCents).toEqual({ last7Days: 9000, last30Days: 0 });
    expect(s.rating).toBe(4.6);
    expect(s.trustedProgress.bookings).toEqual({ current: 12, target: 20 });
    expect(s.trustedProgress.clients).toEqual({ current: 7, target: 10 });
    expect(s.trustedProgress.verified).toEqual({ current: true, required: true });
    expect(s.trustedProgress).toMatchObject({ cancelRate: 0.2, maxCancelRate: 0.05 });
  });

  it('response time: the median in minutes, null below 3 answers', async () => {
    db.booking.aggregate.mockReset();
    db.booking.aggregate.mockResolvedValue({ _sum: { creatorCents: null } });
    db.booking.count.mockResolvedValue(0);
    db.profileView.count.mockResolvedValue(0);
    answers(5, 400);
    expect((await getCreatorStats('u1', NOW)).responseMinutes).toBeNull();
    answers(5, 400, 30);
    expect((await getCreatorStats('u1', NOW)).responseMinutes).toBe(30);
    answers(10, 20, 31, 900);
    expect((await getCreatorStats('u1', NOW)).responseMinutes).toBe(26);
    answers(0, 0, 0);
    expect((await getCreatorStats('u1', NOW)).responseMinutes).toBe(1);
  });

  it('counts only answers of the creator to requests, over 90 days', async () => {
    await getCreatorStats('u1', NOW);
    expect(db.bookingEvent.findMany.mock.calls[0][0].where).toEqual({
      from: 'REQUESTED', to: { in: ['ACCEPTED', 'DECLINED'] }, actorId: 'u1', at: { gte: new Date('2026-10-04T12:00:00Z') }, booking: { creatorId: 'c1', chatOfferId: null },
    });
  });

  it('cancel rate is 0 without any booking', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1', userId: 'u1', completedCount: 0, cancelCount: 0, uniqueClients: 0, ratingSum: 0, ratingCount: 0 });
    expect((await getCreatorStats('u1', NOW)).trustedProgress.cancelRate).toBe(0);
  });

  it('accept rate is null with no decided requests', async () => {
    db.booking.count.mockReset();
    db.booking.count.mockResolvedValue(0);
    expect((await getCreatorStats('u1')).acceptRate).toBeNull();
  });
});
