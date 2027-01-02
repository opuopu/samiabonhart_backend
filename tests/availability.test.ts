import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ queryRaw: vi.fn(), cpFind: vi.fn(), rule: vi.fn(), isPlus: vi.fn() }));
vi.mock('../src/lib/prisma', () => ({
  prisma: { $queryRaw: m.queryRaw, user: { findUnique: vi.fn().mockResolvedValue(null) }, creatorProfile: { findFirst: m.cpFind }, booking: { findMany: vi.fn().mockResolvedValue([]) }, studioEvent: { findMany: vi.fn().mockResolvedValue([]) } },
}));
vi.mock('../src/lib/plus', () => ({ isPlus: m.isPlus }));
vi.mock('../src/lib/businessRules', () => ({ getBusinessRule: m.rule }));

import { channelsFor } from '../src/lib/notify';
import { CreatorProfileValidation } from '../src/modules/CreatorProfile/creatorProfile.validation';
import { DiscoveryService } from '../src/modules/Discovery/discovery.service';

const update = (body: unknown) => CreatorProfileValidation.update.safeParse({ body });
const future = () => new Date(Date.now() + 5 * 86_400_000).toISOString();

describe('availability JSON validation (CRTR-09)', () => {
  it('accepts weekly hours with a time zone', () => {
    const r = update({ availability: { timezone: 'America/New_York', weekly: { mon: [{ start: '09:00', end: '12:00' }, { start: '13:00', end: '17:30' }], sun: [] } } });
    expect(r.success).toBe(true);
  });

  it.each([
    ['unknown day', { weekly: { funday: [] } }],
    ['bad time', { weekly: { mon: [{ start: '9am', end: '17:00' }] } }],
    ['end before start', { weekly: { mon: [{ start: '17:00', end: '09:00' }] } }],
    ['overlap', { weekly: { mon: [{ start: '09:00', end: '12:00' }, { start: '11:00', end: '13:00' }] } }],
    ['unknown zone', { timezone: 'Mars/Base' }],
    ['extra key', { weekly: { mon: [{ start: '09:00', end: '10:00', note: 'x' }] } }],
    ['too many ranges', { weekly: { mon: [1, 2, 3, 4, 5].map((i) => ({ start: `0${i}:00`, end: `0${i}:30` })) } }],
  ])('rejects %s', (_n, availability) => {
    expect(update({ availability }).success).toBe(false);
  });

  it('validates vacationUntil: future date or null only, and the travel radius', () => {
    expect(update({ vacationUntil: future() }).success).toBe(true);
    expect(update({ vacationUntil: null }).success).toBe(true);
    expect(update({ vacationUntil: new Date(Date.now() - 1000).toISOString() }).success).toBe(false);
    expect(update({ vacationUntil: 'soon' }).success).toBe(false);
    expect(update({ travelRadiusMi: 101 }).success).toBe(false);
  });
});

describe('vacation hides creators from discovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.queryRaw.mockResolvedValue([]);
    m.isPlus.mockResolvedValue(true);
    m.rule.mockResolvedValue(30);
  });

  it('adds the vacation filter to list and search queries', async () => {
    await DiscoveryService.creators('viewer-1', { lat: 38.9, lng: -77.2 } as any);
    await DiscoveryService.search('viewer-1', { lat: 38.9, lng: -77.2, q: 'cam' } as any);
    expect(m.queryRaw).toHaveBeenCalled();
    for (const [sql] of m.queryRaw.mock.calls.filter(([q]) => q.sql.includes("ORDER BY"))) {
      expect(sql.sql).toContain('"vacationUntil" IS NULL OR cp."vacationUntil" <= now()');
    }
  });

  it('offers no slots while on vacation, slots after it ends', async () => {
    const weekly = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, [{ start: '09:00', end: '12:00' }]]));
    const base = { id: 'c1', availability: { timezone: 'UTC', weekly } };
    const now = new Date('2030-01-01T00:00:00Z');
    m.cpFind.mockResolvedValueOnce({ ...base, vacationUntil: new Date('2030-01-10T00:00:00Z') });
    expect(await DiscoveryService.getAvailability('u1', '2030-01-05', now)).toMatchObject({ slots: [], vacationUntil: new Date('2030-01-10T00:00:00Z') });
    m.cpFind.mockResolvedValueOnce({ ...base, vacationUntil: new Date('2029-12-31T00:00:00Z') });
    const after = await DiscoveryService.getAvailability('u1', '2030-01-05', now);
    expect(after.slots.length).toBeGreaterThan(0);
    expect(after.vacationUntil).toBeNull(); // over
  });
});

describe('notification settings (NOTIF-02)', () => {
  const off = { push: false, email: false, muted: ['booking.accepted', 'payment.released', 'policy.warning'] };
  const opts = { title: 't', body: 'b' };

  it('respects settings for ordinary events', () => {
    expect(channelsFor(off, 'booking.accepted', opts)).toEqual({ push: false, email: false });
    expect(channelsFor(off, 'review.new', opts)).toEqual({ push: false, email: false });
  });

  it('always sends payment, payout, policy and verification messages', () => {
    for (const t of ['payment.released', 'payment.auto_release_reminder', 'payment.dispute_opened', 'payout.sent', 'policy.warning', 'verification.result']) {
      expect(channelsFor(off, t, opts)).toEqual({ push: true, email: true });
    }
  });
});
