import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  userFind: vi.fn(),
  userFindFirst: vi.fn(),
  userMany: vi.fn(),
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
    user: { findUnique: m.userFind, findFirst: m.userFindFirst, findMany: m.userMany },
    block: { findFirst: m.blockFind },
    booking: { count: vi.fn().mockResolvedValue(0) },
    profileView: { create: m.viewCreate, count: m.viewCount, groupBy: m.viewMany },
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
const row = (id: string, mi: number, total = 1, lat = 38.912345, lng = -77.198765) => ({
  id, displayName: `Name ${id}`, handle: `h${id}`, avatarUrl: `https://img/${id}.jpg`,
  skills: ['Photographer'], distanceM: mi * MI, lat, lng, ratingAvg: 4.8, ratingCount: 5,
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
    expect(Object.keys(t[0]).sort()).toEqual(['blurredPhoto', 'distanceMi', 'lat', 'lng', 'locked', 'role']);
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

describe('goal filter', () => {
  const sqlOf = (call: any[]) => {
    const q = call[0];
    return { text: (q.strings ?? []).join('?'), values: q.values ?? [] };
  };

  it('creators: filters by an active offer for the goal', async () => {
    m.isPlus.mockResolvedValue(true);
    m.queryRaw.mockResolvedValue([]);
    const res = await request(app).get(`/creators${near}&goal=REEL`);
    expect(res.status).toBe(200);
    const { text, values } = sqlOf(m.queryRaw.mock.calls[0]);
    expect(text).toContain('::"Goal" = ANY(o."goals")');
    expect(values).toContain('REEL');
  });

  it('search: goal passes through too', async () => {
    m.isPlus.mockResolvedValue(true);
    m.queryRaw.mockResolvedValue([]);
    const res = await request(app).get(`/search?q=ana&lat=38.9&lng=-77.2&goal=BIZ`);
    expect(res.status).toBe(200);
    expect(sqlOf(m.queryRaw.mock.calls[0]).values).toContain('BIZ');
  });

  it('no goal: no goal clause', async () => {
    m.isPlus.mockResolvedValue(true);
    m.queryRaw.mockResolvedValue([]);
    await request(app).get(`/creators${near}`);
    expect(sqlOf(m.queryRaw.mock.calls[0]).text).not.toContain('"Goal"');
  });

  it('unknown goal is rejected', async () => {
    const { creatorsQuerySchema, searchQuerySchema } = await import('../src/modules/Discovery/discovery.validation');
    expect(creatorsQuerySchema.safeParse({ lat: 1, lng: 1, goal: 'NOPE' }).success).toBe(false);
    expect(searchQuerySchema.safeParse({ q: 'a', lat: 1, lng: 1, goal: 'VIRAL' }).success).toBe(true);
    const res = await request(app).get(`/creators${near}&goal=NOPE`);
    expect(res.status).not.toBe(200);
    expect(m.queryRaw).not.toHaveBeenCalled();
  });
});

describe('map coordinates', () => {
  it('unlocked results get lat/lng rounded to 2 decimals; teasers get a 0.1 degree grid point', async () => {
    m.isPlus.mockResolvedValue(false);
    m.queryRaw
      .mockResolvedValueOnce([row('a', 5, 1, 38.912345, -77.198765), row('b', 6, 1, 38.876, -77.004)])
      .mockResolvedValueOnce([row('locked', 55, 1, 39.456789, -76.123456)]);
    const res = await request(app).get(`/creators${near}`);
    expect(res.status).toBe(200);
    const [a, b] = res.body.data.creators;
    expect(a).toMatchObject({ lat: 38.91, lng: -77.2 });
    expect(b).toMatchObject({ lat: 38.88, lng: -77 });
    for (const c of res.body.data.creators) {
      expect(Math.round(c.lat * 100) / 100).toBe(c.lat);
      expect(Math.round(c.lng * 100) / 100).toBe(c.lng);
    }
    const t = res.body.data.teasers[0];
    expect(t).toMatchObject({ lat: 39.5, lng: -76.1 });
    const raw = JSON.stringify(res.body.data);
    for (const s of ['38.912345', '77.198765', '39.45', '76.12']) expect(raw).not.toContain(s);
  });

  it('creator who picked no skills gets an empty list, not null', async () => {
    m.isPlus.mockResolvedValue(true);
    m.queryRaw.mockResolvedValue([{ ...row('a', 5), skills: null }]);
    for (const url of [`/creators${near}`, `/search${near}&q=ana`, `/creators/featured${near}`]) {
      const res = await request(app).get(url);
      expect(res.status).toBe(200);
      const list = Array.isArray(res.body.data) ? res.body.data : res.body.data.creators;
      expect(list[0].skills).toEqual([]);
    }
  });

  it('creator without stored location gets null coordinates', async () => {
    m.isPlus.mockResolvedValue(true);
    m.queryRaw.mockResolvedValue([{ ...row('n', 3), lat: null, lng: null }]);
    const res = await request(app).get(`/creators${near}`);
    expect(res.body.data.creators[0]).toMatchObject({ lat: null, lng: null });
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

  it('Plus: one row per person, with the last time and the number of views', async () => {
    m.isPlus.mockResolvedValue(true);
    m.viewCount.mockResolvedValue(4);
    m.viewMany.mockResolvedValue([
      { viewerId: 'v', _max: { at: new Date(5000) }, _count: { _all: 3 } },
      { viewerId: 'w', _max: { at: new Date(0) }, _count: { _all: 1 } },
    ]);
    m.userMany.mockResolvedValue([{ id: 'w', handle: 'wes' }, { id: 'v', handle: 'vi' }]);
    const res = await request(app).get('/profile-views/who-viewed');
    expect(res.body.data).toMatchObject({ locked: false, count: 4 });
    // Handles only: no name, no avatar.
    expect(res.body.data.viewers).toEqual([
      { id: 'v', handle: 'vi', at: new Date(5000).toISOString(), views: 3 },
      { id: 'w', handle: 'wes', at: new Date(0).toISOString(), views: 1 },
    ]);
    expect(m.viewMany.mock.calls[0][0]).toMatchObject({ by: ['viewerId'], where: { viewedId: 'viewer-1' }, orderBy: { _max: { at: 'desc' } } });
    expect(m.userMany.mock.calls[0][0].select).toEqual({ id: true, handle: true });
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

const sqlOf = (call: number) => (m.queryRaw.mock.calls[call][0] as any).sql as string;
const noLimitRules = async (k: string) =>
  ({ FREE_MAX_RADIUS_MI: 30, PLUS_MAX_RADIUS_MI: 0, TEASER_MAX_COUNT: 12 } as Record<string, number>)[k];

describe('Plus radius: PLUS_MAX_RADIUS_MI 0 = no limit', () => {
  it('Plus radius is not capped; anywhere drops the distance filter', async () => {
    m.rule.mockImplementation(noLimitRules);
    m.isPlus.mockResolvedValue(true);
    m.queryRaw.mockResolvedValue([row('far', 900)]);
    const big = await request(app).get(`/creators${near}&radiusMi=900`);
    expect(big.body.data.radiusMi).toBe(900);
    expect(sqlOf(0)).toContain('ST_DWithin');
    m.queryRaw.mockClear();
    const any = await request(app).get(`/creators${near}&anywhere=true`);
    expect(any.body.data.radiusMi).toBeNull();
    expect(sqlOf(0)).not.toContain('ST_DWithin');
    expect(any.body.data.teasers).toEqual([]);
  });

  it('free stays at 30 mi; teasers come from any distance beyond it', async () => {
    m.rule.mockImplementation(noLimitRules);
    m.isPlus.mockResolvedValue(false);
    m.queryRaw.mockResolvedValueOnce([row('a', 5)]).mockResolvedValueOnce([row('x', 2500, 1)]);
    const res = await request(app).get(`/creators${near}&radiusMi=500&anywhere=true`);
    expect(res.body.data.radiusMi).toBe(30);
    expect(sqlOf(0)).toContain('ST_DWithin');
    expect(sqlOf(1)).not.toContain('ST_DWithin'); // teaser ring has no outer limit
    expect(res.body.data.teasers[0]).toEqual({ locked: true, blurredPhoto: true, role: 'Photographer', distanceMi: 2500, lat: 38.9, lng: -77.2 });
  });
});

describe('featured row', () => {
  it('GET /creators/featured: featured only, admin flag counts, free gets teasers beyond 30 mi', async () => {
    m.isPlus.mockResolvedValue(false);
    m.queryRaw.mockResolvedValueOnce([{ ...row('f', 3), featured: true }]).mockResolvedValueOnce([row('far', 80, 4)]);
    const res = await request(app).get(`/creators/featured${near}&limit=5`);
    expect(res.status).toBe(200);
    expect(res.body.data.creators.map((c: any) => [c.id, c.featured])).toEqual([['f', true]]);
    expect(sqlOf(0)).toContain('cp."featured" = true');
    expect(res.body.data.teasers).toHaveLength(1);
    expect(res.body.data.teaserCount).toBe(4);
    expect(m.userFindFirst).not.toHaveBeenCalled(); // not routed to /creators/:id
  });
});
