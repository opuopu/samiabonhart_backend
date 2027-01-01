import { describe, expect, it } from 'vitest';
import { buildMetrics, parseRange, ratio, TRawMetrics } from '../src/modules/Metrics/metrics.helpers';

const range = { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-12-01T00:00:00Z') };

const raw = (over: Partial<TRawMetrics> = {}): TRawMetrics => ({
  signupsByRole: [{ role: 'CLIENT', n: 40 }, { role: 'CREATOR', n: 8 }, { role: 'BOTH', n: 2 }],
  signupsByCity: Array.from({ length: 25 }, (_, i) => ({ city: `City ${i}`, n: i + 1 })),
  verification: { started: 8, verified: 6 },
  medianHoursToFirstBooking: 26.666,
  bookings: { created: 50, resolved: 40, completed: 30 },
  repeat: { clients: 20, repeatClients: 5 },
  money: { gmvCents: 180_000, platformFeeCents: 18_000 },
  cancels: [{ tier: 'BEFORE_ACCEPT', n: 3 }, { tier: 'EARLY', n: 2 }, { tier: 'LATE', n: 1 }, { tier: 'NO_SHOW', n: 1 }, { tier: 'CREATOR_CANCEL', n: 2 }],
  disputes: 3,
  plusTrialStarts: 12,
  plusTrialConversions: 4,
  studioTrialStarts: 3,
  studioTrialConversions: 2,
  plusMembers: 20,
  studioMembers: 5,
  lockedProfileTaps: 90,
  meetupRsvps: 15,
  bookingsWithin14DaysOfMeetup: 6,
  offAppReports: 2,
  signupsBySource: [{ source: 'NONE', n: 30 }, { source: 'CREATOR_CODE', n: 15 }, { source: 'AGENCY_CODE', n: 5 }],
  approvedCreatorsByCity: [{ city: 'Austin', n: 4 }, { city: null, n: 1 }],
  firstBookings: 12,
  repeatBookings: 7,
  discounts: { referralDiscountCents: 5_000, referralReturnCents: 1_500, promoCents: 900 },
  ...over,
});

describe('metrics math', () => {
  it('builds every metric from fixture numbers', () => {
    const m = buildMetrics(range, raw());
    expect(m.period).toEqual({ from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' });
    expect(m.signupsByRole).toEqual({ CLIENT: 40, CREATOR: 8, BOTH: 2, total: 50 });
    expect(m.signupsByCity).toHaveLength(20);
    expect(m.signupsByCity[0]).toEqual({ city: 'City 24', count: 25 });
    expect(m.creatorVerificationCompletion).toEqual({ started: 8, verified: 6, rate: 0.75 });
    expect(m.medianHoursToFirstBooking).toBe(26.7);
    expect(m.bookingCompletionRate).toEqual({ completed: 30, resolved: 40, rate: 0.75 });
    expect(m.repeatBookingRate).toEqual({ repeatClients: 5, clients: 20, rate: 0.25 });
    expect(m.takeRate).toEqual({ gmvCents: 180_000, platformFeeCents: 18_000, rate: 0.1 });
    expect(Number.isInteger(m.takeRate.gmvCents) && Number.isInteger(m.takeRate.platformFeeCents)).toBe(true);
    expect(m.cancellationsByTier).toEqual({ free: 3, credit: 2, late: 1, noShow: 1, creator: 2, total: 9 });
    expect(m.disputesPer100Bookings).toEqual({ disputes: 3, bookings: 50, rate: 6 });
    expect(m).toMatchObject({
      plusTrialStarts: 12, plusTrialConversions: 4, studioTrialStarts: 3, studioTrialConversions: 2, plusMembers: 20, studioMembers: 5,
      lockedProfileTaps: 90, meetupRsvps: 15, bookingsWithin14DaysOfMeetup: 6, offAppReports: 2,
    });
  });

  it('signup sources, creators by city, first and repeat bookings, discounts', () => {
    const m = buildMetrics(range, raw());
    expect(m.signupsBySource).toEqual({ NONE: 30, CREATOR_CODE: 15, AGENCY_CODE: 5, PERSONAL_INVITE: 0, FRIEND_INVITE: 0 });
    expect(m.approvedCreatorsByCity).toEqual([{ city: 'Austin', count: 4 }, { city: null, count: 1 }]);
    expect(m).toMatchObject({ firstBookings: 12, repeatBookings: 7, discountsGiven: { referralCents: 3_500, promoCents: 900 } });
  });

  it('empty period: zero counts and null rates, never NaN', () => {
    const m = buildMetrics(range, raw({
      signupsByRole: [], signupsByCity: [], verification: { started: 0, verified: 0 }, medianHoursToFirstBooking: null,
      bookings: { created: 0, resolved: 0, completed: 0 }, repeat: { clients: 0, repeatClients: 0 }, money: { gmvCents: 0, platformFeeCents: 0 },
      cancels: [{ tier: 'UNKNOWN', n: 4 }], disputes: 0,
    }));
    expect(m.signupsByRole).toEqual({ CLIENT: 0, CREATOR: 0, BOTH: 0, total: 0 });
    expect(m.creatorVerificationCompletion.rate).toBeNull();
    expect(m.medianHoursToFirstBooking).toBeNull();
    expect(m.takeRate.rate).toBeNull();
    expect(m.cancellationsByTier.total).toBe(0);
    expect(m.disputesPer100Bookings.rate).toBeNull();
  });

  it('ratio rounds to 4 places', () => {
    expect(ratio(1, 3)).toBe(0.3333);
    expect(ratio(5, 0)).toBeNull();
  });

  it('range defaults to the last 30 days and rejects bad periods', () => {
    const now = new Date('2026-12-13T00:00:00Z');
    expect(parseRange({}, now)).toEqual({ from: new Date('2026-11-13T00:00:00Z'), to: now });
    expect(() => parseRange({ from: now, to: now })).toThrow('before');
    expect(() => parseRange({ from: new Date('2025-01-01'), to: now })).toThrow('at most');
  });
});
