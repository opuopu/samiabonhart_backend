import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/prisma', () => ({
  prisma: { booking: { findMany: vi.fn() }, review: { findMany: vi.fn() }, report: { findMany: vi.fn().mockResolvedValue([]) } },
}));

import { prisma } from '../src/lib/prisma';
import { ProfileService } from '../src/modules/Profile/profile.service';

const db = prisma as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;

beforeEach(() => {
  vi.clearAllMocks();
  db.report.findMany.mockResolvedValue([]);
});

describe('GET /me/stats', () => {
  it('only reads the caller own bookings and reviews, and returns no private fields', async () => {
    db.booking.findMany.mockResolvedValue([{ creatorId: 'c1' }, { creatorId: 'c1' }, { creatorId: 'c2' }]);
    db.review.findMany.mockResolvedValue([
      { id: 'r1', rating: 5, text: 'Great', createdAt: new Date(), author: { displayName: 'Maya', handle: 'maya', avatarUrl: null } },
      { id: 'r2', rating: 4, text: null, createdAt: new Date(), author: { displayName: null, handle: 'jo', avatarUrl: null } },
    ]);
    const s = await ProfileService.getMyStats('u1');
    expect(db.booking.findMany.mock.calls[0][0].where).toEqual({ clientId: 'u1', status: 'RELEASED' });
    expect(db.review.findMany.mock.calls[0][0].where).toEqual({ subjectId: 'u1', booking: { clientId: 'u1' } });
    expect(s).toMatchObject({ sessions: 3, creatorsMet: 2, rating: 4.5, ratingCount: 2 });
    expect(JSON.stringify(s)).not.toMatch(/email|phone|lat|lng|legalName/);
    expect(s.reviews[1].by).toBe('jo');
  });

  it('returns null rating and empty list when there is no data', async () => {
    db.booking.findMany.mockResolvedValue([]);
    db.review.findMany.mockResolvedValue([]);
    expect(await ProfileService.getMyStats('u1')).toMatchObject({ sessions: 0, creatorsMet: 0, rating: null, reviews: [] });
  });
});
