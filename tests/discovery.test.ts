import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  userFind: vi.fn(),
  userFindFirst: vi.fn(),
  blockFind: vi.fn(),
  viewCreate: vi.fn(),
  viewCount: vi.fn(),
  viewMany: vi.fn(),
  isPlus: vi.fn(),
  rule: vi.fn(),
}));

vi.mock('../src/lib/prisma', () => ({
  prisma: {
    $queryRaw: m.queryRaw,
    user: { findUnique: m.userFind, findFirst: m.userFindFirst },
    block: { findFirst: m.blockFind },
    profileView: { create: m.viewCreate, count: m.viewCount, findMany: m.viewMany },
    city: { findMany: vi.fn() },
  },
}));
vi.mock('../src/lib/plus', () => ({ isPlus: m.isPlus }));
vi.mock('../src/lib/businessRules', () => ({ getBusinessRule: m.rule }));
vi.mock('../src/middlewares/auth', () => ({
  default: () => (req: any, _res: any, next: any) => {
    req.user = { id: 'viewer-1', role: 'CLIENT' };
    next();
  },
}));

import { DiscoveryRoutes } from '../src/modules/Discovery/discovery.route';
import { ProfileViewRoutes } from '../src/modules/ProfileView/profileView.route';

const app = express();
app.use(express.json());
app.use('/', DiscoveryRoutes);
app.use('/profile-views', ProfileViewRoutes);

const MI = 1609.344;
const row = (id: string, mi: number, total = 1) => ({
  id, displayName: `Name ${id}`, handle: `h${id}`, avatarUrl: `https://img/${id}.jpg`,
  skills: ['Photographer'], distanceM: mi * MI, ratingAvg: 4.8, ratingCount: 5,
  online: true, featured: false, fromPriceCents: 5000, total,
});

const near = '?lat=38.9&lng=-77.2';

beforeEach(() => {
  vi.resetAllMocks();
  m.rule.mockImplementation(async (k: string) =>
    ({ FREE_MAX_RADIUS_MI: 30, PLUS_MAX_RADIUS_MI: 100, TEASER_MAX_COUNT: 12 })[k],
  );
  m.userFind.mockResolvedValue({ lat: 38.9, lng: -77.2, privateBrowsing: false });
});

describe('teasers', () => {
  it('free user: locked ring has no identifying fields', async () => {
    m.isPlus.mockResolvedValue(false);
    m.queryRaw
      .mockResolvedValueOnce([row('a', 5)])
      .mockResolvedValueOnce([row('secret-id', 55.4, 3), row('secret-id-2', 70, 3)]);
    const res = await request(app).get(`/creators${near}`);
    expect(res.status).toBe(200);
    expect(res.body.data.creators[0].id).toBe('a');
    const t = res.body.data.teasers;
    expect(t).toHaveLength(2);
    expect(Object.keys(t[0]).sort()).toEqual(['blurredPhoto', 'distanceMi', 'locked', 'role']);
    expect(t[0]).toMatchObject({ locked: true, blurredPhoto: true, role: 'Photographer', distanceMi: 55 });
    expect(res.body.data.teaserCount).toBe(3);
    const raw = JSON.stringify(t);
    for (const s of ['secret-id', 'Name', 'img', 'handle']) expect(raw).not.toContain(s);
  });

  it('free radius is capped at 30 mi', async () => {
    m.isPlus.mockResolvedValue(false);
    m.queryRaw.mockResolvedValue([]);
    const res = await request(app).get(`/creators${near}&radiusMi=100`);
    expect(res.body.data.radiusMi).toBe(30);
  });
});

describe('Plus', () => {
  it('allows 100 mi, no teasers, caps above 100', async () => {
    m.isPlus.mockResolvedValue(true);
    m.queryRaw.mockResolvedValue([row('far', 90)]);
    const res = await request(app).get(`/creators${near}&radiusMi=100`);
    expect(res.body.data.radiusMi).toBe(100);
    expect(res.body.data.teasers).toEqual([]);
    expect(res.body.data.creators[0].id).toBe('far');
    expect(m.queryRaw).toHaveBeenCalledTimes(1);
    const over = await request(app).get(`/creators${near}&radiusMi=500`);
    expect(over.body.data.radiusMi).toBe(100);
  });
});

describe('402 paths', () => {
  it('other-city search centre for free user', async () => {
    m.isPlus.mockResolvedValue(false);
    const res = await request(app).get('/creators?lat=40.7&lng=-74.0');
    expect(res.status).toBe(402);
    expect(res.body.data).toEqual({ upgrade: true });
    expect(res.body.upgrade).toBe(true);
  });

  it('other-city text search for free user', async () => {
    m.isPlus.mockResolvedValue(false);
    const res = await request(app).get('/search?q=ana&lat=40.7&lng=-74.0');
    expect(res.status).toBe(402);
  });

  it('plus user can search another city', async () => {
    m.isPlus.mockResolvedValue(true);
    m.queryRaw.mockResolvedValue([]);
    const res = await request(app).get('/search?q=ana&lat=40.7&lng=-74.0');
    expect(res.status).toBe(200);
  });

  it('profile beyond free radius for free user', async () => {
    m.isPlus.mockResolvedValue(false);
    m.blockFind.mockResolvedValue(null);
    m.userFindFirst.mockResolvedValue({
      id: 'c1', handle: 'c', displayName: 'C', avatarUrl: null, lat: 40.7, lng: -74.0,
      creator: { displayName: 'C', bio: '', city: null, skills: [], level: null, online: false,
        ratingSum: 0, ratingCount: 0, completedCount: 0, trusted: false, offers: [] },
    });
    const res = await request(app).get('/creators/c1');
    expect(res.status).toBe(402);
    expect(res.body.data).toEqual({ upgrade: true });
    expect(m.viewCreate).not.toHaveBeenCalled();
  });

  it('blocked creator is 404', async () => {
    m.isPlus.mockResolvedValue(false);
    m.blockFind.mockResolvedValue({ blockerId: 'x' });
    const res = await request(app).get('/creators/c1');
    expect(res.status).toBe(404);
  });
});

describe('who viewed', () => {
  it('free: count only', async () => {
    m.isPlus.mockResolvedValue(false);
    m.viewCount.mockResolvedValue(7);
    const res = await request(app).get('/profile-views/who-viewed');
    expect(res.body.data).toEqual({ count: 7, viewers: null, locked: true });
    expect(m.viewMany).not.toHaveBeenCalled();
  });

  it('Plus: list', async () => {
    m.isPlus.mockResolvedValue(true);
    m.viewCount.mockResolvedValue(1);
    m.viewMany.mockResolvedValue([{ at: new Date(0), viewer: { id: 'v', displayName: 'Vi', handle: 'vi', avatarUrl: null } }]);
    const res = await request(app).get('/profile-views/who-viewed');
    expect(res.body.data.locked).toBe(false);
    expect(res.body.data.viewers[0]).toMatchObject({ id: 'v', displayName: 'Vi' });
  });
});

describe('recording views', () => {
  it('records for a normal viewer, skips Plus private browsing', async () => {
    const { ProfileViewService } = await import('../src/modules/ProfileView/profileView.service');
    m.isPlus.mockResolvedValue(true);
    m.userFind.mockResolvedValue({ privateBrowsing: false });
    expect(await ProfileViewService.record('a', 'b')).toBe(true);
    m.userFind.mockResolvedValue({ privateBrowsing: true });
    expect(await ProfileViewService.record('a', 'b')).toBe(false);
    m.isPlus.mockResolvedValue(false); // lapsed Plus: flag ignored
    expect(await ProfileViewService.record('a', 'b')).toBe(true);
    expect(m.viewCreate).toHaveBeenCalledTimes(2);
  });
});
