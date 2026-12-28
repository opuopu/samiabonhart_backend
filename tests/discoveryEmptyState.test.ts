import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  userFind: vi.fn(),
  upsert: vi.fn(),
  cpFind: vi.fn(),
  isPlus: vi.fn(),
  rule: vi.fn(),
  notify: vi.fn(),
}));

vi.mock('../src/lib/prisma', () => ({
  prisma: {
    $queryRaw: m.queryRaw,
    user: { findUnique: m.userFind },
    emptyStateSeen: { upsert: m.upsert },
    creatorProfile: { findUnique: m.cpFind },
  },
}));
vi.mock('../src/lib/plus', () => ({ isPlus: m.isPlus }));
vi.mock('../src/lib/businessRules', () => ({ getBusinessRule: m.rule }));
vi.mock('../src/lib/notify', () => ({ notify: m.notify }));
vi.mock('../src/middlewares/auth', () => ({
  default: () => (req: any, _res: any, next: any) => {
    req.user = { id: 'viewer-1', role: 'CLIENT' };
    next();
  },
}));

import { DiscoveryRoutes } from '../src/modules/Discovery/discovery.route';
import { notifyCreatorJoined } from '../src/modules/Discovery/discovery.emptyState';

const app = express();
app.use(express.json());
app.use('/', DiscoveryRoutes);

const sqlText = (call: any[]) => (call[0].strings ? call[0].strings.join('?') : String(call[0]));
const LIVE = { status: 'APPROVED', idStatus: 'VERIFIED', payoutReady: true, marketOpen: true };
const near = '?lat=38.9&lng=-77.2';

beforeEach(() => {
  vi.resetAllMocks();
  m.rule.mockImplementation(async (k: string) =>
    ({ FREE_MAX_RADIUS_MI: 30, PLUS_MAX_RADIUS_MI: 100, TEASER_MAX_COUNT: 12 })[k],
  );
  m.userFind.mockResolvedValue({ lat: 38.9, lng: -77.2 });
  m.isPlus.mockResolvedValue(true);
});

describe('empty city flag', () => {
  it('is true when no creator exists at any distance', async () => {
    m.queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ n: 0n }]);
    const res = await request(app).get(`/creators${near}`);
    expect(res.status).toBe(200);
    expect(res.body.data.emptyCity).toBe(true);
  });

  it('is false when a creator exists beyond the radius', async () => {
    m.queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ n: 3n }]);
    const res = await request(app).get(`/creators${near}`);
    expect(res.body.data.emptyCity).toBe(false);
  });
});

describe('POST /empty-state-seen', () => {
  it('writes the row for the caller', async () => {
    m.upsert.mockResolvedValue({ userId: 'viewer-1', seenAt: new Date() });
    const res = await request(app).post("/discovery/empty-state-seen").send({ placeName: 'Leeds' });
    expect(res.status).toBe(200);
    expect(m.upsert.mock.calls[0][0].where).toEqual({ userId: 'viewer-1' });
    expect(m.upsert.mock.calls[0][0].create.placeName).toBe('Leeds');
  });
});

describe('notifyCreatorJoined', () => {
  it('pushes to each user who saw the empty state nearby', async () => {
    m.cpFind.mockResolvedValue(LIVE);
    m.queryRaw.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    expect(await notifyCreatorJoined('c1')).toBe(2);
    expect(m.notify).toHaveBeenCalledTimes(2);
    expect(m.notify.mock.calls[0][3].title).toBe('A creator just joined near you');
  });

  it('does nothing while the creator is on vacation', async () => {
    m.cpFind.mockResolvedValue({ ...LIVE, vacationUntil: new Date(Date.now() + 86_400_000) });
    expect(await notifyCreatorJoined('c1')).toBe(0);
    expect(m.queryRaw).not.toHaveBeenCalled();
    expect(m.notify).not.toHaveBeenCalled();
    m.cpFind.mockResolvedValue({ ...LIVE, vacationUntil: new Date(Date.now() - 86_400_000) });
    m.queryRaw.mockResolvedValue([{ id: 'a' }]);
    expect(await notifyCreatorJoined('c1')).toBe(1);
  });

  it('does nothing until the creator is live', async () => {
    for (const off of [{ status: 'PENDING' }, { idStatus: 'PENDING' }, { payoutReady: false }, { marketOpen: false }]) {
      m.cpFind.mockResolvedValue({ ...LIVE, ...off });
      expect(await notifyCreatorJoined('c1')).toBe(0);
    }
    expect(m.notify).not.toHaveBeenCalled();
  });
});

describe('search filters', () => {
  beforeEach(() => m.queryRaw.mockResolvedValue([]));

  it('adds trusted and available-today clauses', async () => {
    await request(app).get(`/search${near}&q=a&trustedOnly=true&availableToday=true`);
    const sql = sqlText(m.queryRaw.mock.calls[0]);
    expect(sql).toContain('cp."trusted" = true');
    expect(sql).toContain('weekly');
  });

  it('maxDistance narrows the radius', async () => {
    const res = await request(app).get(`/search${near}&q=a&maxDistance=7&radiusMi=20`);
    expect(res.body.data.radiusMi).toBe(7);
  });

  it('passes mode, price and rating filters', async () => {
    const res = await request(app).get(`/search${near}&q=a&mode=TEACH&minPriceCents=1000&maxPriceCents=9000&minRating=4.5`);
    expect(res.status).toBe(200);
    const sql = sqlText(m.queryRaw.mock.calls[0]);
    expect(sql).toContain('"mode"');
    expect(sql).toContain('"priceCents" >=');
    expect(sql).toContain('"priceCents" <=');
  });

  it('rejects a bad boolean', async () => {
    const res = await request(app).get(`/search${near}&q=a&trustedOnly=maybe`);
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});
