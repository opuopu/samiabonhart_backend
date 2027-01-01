import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(async () => ({ idStatus: 'VERIFIED', blueCheck: true })) },
  creatorProfile: { findUnique: vi.fn() },
  profileView: { count: vi.fn() },
  booking: { count: vi.fn(), aggregate: vi.fn() },
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/modules/Trusted/trusted.service', () => ({
  loadTrustedRules: vi.fn(async () => ({ minBookings: 20, minClients: 10, minRating: 4.5, maxCancelRate: 0.05, requiresVerified: true })),
}));

import { getCreatorStats } from '../src/modules/CreatorProfile/creatorProfile.stats';

beforeEach(() => {
  vi.clearAllMocks();
  db.creatorProfile.findUnique.mockResolvedValue({
    id: 'c1', userId: 'u1', completedCount: 12, uniqueClients: 7, ratingSum: 46, ratingCount: 10, idStatus: 'VERIFIED', trusted: false,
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
  });

  it('accept rate is null with no decided requests', async () => {
    db.booking.count.mockReset();
    db.booking.count.mockResolvedValue(0);
    expect((await getCreatorStats('u1')).acceptRate).toBeNull();
  });
});
