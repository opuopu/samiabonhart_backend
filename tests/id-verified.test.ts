import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  idVerification: { findFirst: vi.fn() },
  creatorProfile: { findUnique: vi.fn(), update: vi.fn() },
  strike: { count: vi.fn() },
  booking: { findMany: vi.fn() },
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));

import { idStatusOf, isIdVerified } from '../src/lib/idVerified';
import requireVerifiedCreator from '../src/middlewares/requireVerifiedCreator';
import { assertCreatorCanWork } from '../src/modules/Booking/booking.service';
import { readinessOf } from '../src/modules/CreatorSetup/creatorSetup.readiness';
import { refreshTrusted } from '../src/modules/Trusted/trusted.service';
import { VerificationService } from '../src/modules/Verification/verification.service';

const verified = { id: 'u1', role: 'CREATOR', idStatus: 'VERIFIED', blueCheck: true };
/** Never written by the real flow: only a seed can leave it. */
const half = { ...verified, blueCheck: false };
const payout = { payoutReady: true, payoutAccountRef: 'acct_1' } as never;

const gate = async () => {
  const next = vi.fn();
  requireVerifiedCreator({ user: { id: 'u1' } } as never, {} as never, next);
  await vi.waitFor(() => expect(next).toHaveBeenCalled());
  return next.mock.calls[0][0]?.statusCode ?? 'open';
};
const answers = async (u: typeof verified) => {
  db.user.findUnique.mockResolvedValue(u);
  const status = await VerificationService.getStatus('u1');
  return {
    online: await gate(),
    accept: await assertCreatorCanWork('u1', payout).then(() => 'open', (e) => e.statusCode),
    status: status.status,
    blueCheck: status.blueCheck,
    checklist: readinessOf({ avatarUrl: 'x', bio: '', portfolioCount: 3, user: u, payoutReady: true }, 3).id,
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  db.idVerification.findFirst.mockResolvedValue(null);
});

describe('one answer to "is the ID verified?"', () => {
  it('needs the status and the blue check', () => {
    expect([isIdVerified(verified), isIdVerified(half), isIdVerified({ idStatus: 'PENDING', blueCheck: true }), isIdVerified(null)]).toEqual([true, false, false, false]);
    expect([idStatusOf(verified), idStatusOf(half), idStatusOf({ idStatus: 'FAILED', blueCheck: false })]).toEqual(['VERIFIED', 'NONE', 'FAILED']);
  });

  it('screens and gates agree, and a half-written row opens nothing', async () => {
    expect(await answers(verified)).toEqual({ online: 'open', accept: 'open', status: 'VERIFIED', blueCheck: true, checklist: true });
    expect(await answers(half)).toEqual({ online: 403, accept: 403, status: 'NOT_STARTED', blueCheck: false, checklist: false });
  });

  it('the Trusted badge reads the same answer, not the copy on the profile', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1', userId: 'u1', idStatus: 'VERIFIED', completedCount: 500, uniqueClients: 500, ratingSum: 2500, ratingCount: 500, cancelCount: 0, trusted: false });
    db.strike.count.mockResolvedValue(0);
    // Two bookings of one client count as one client, which is also saved on the profile.
    db.booking.findMany.mockResolvedValue([{ clientId: 'a' }, { clientId: 'a' }]);
    const rules = { minBookings: 1, minClients: 1, minRating: 4, maxCancelRate: 1, requiresVerified: true };
    db.user.findUnique.mockResolvedValue(half);
    expect(await refreshTrusted('c1', rules)).toBe(false);
    db.user.findUnique.mockResolvedValue(verified);
    expect(await refreshTrusted('c1', rules)).toBe(true);
    expect(db.creatorProfile.update).toHaveBeenLastCalledWith({ where: { id: 'c1' }, data: { trusted: true, uniqueClients: 1 } });
    expect(await refreshTrusted('c1', { ...rules, minClients: 2 })).toBe(false);
  });
});
