import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ queryRaw: vi.fn(), userFind: vi.fn(), isPlus: vi.fn(), rule: vi.fn() }));

vi.mock('../src/lib/prisma', () => ({ prisma: { $queryRaw: m.queryRaw, user: { findUnique: m.userFind } } }));
vi.mock('../src/lib/plus', () => ({ isPlus: m.isPlus }));
vi.mock('../src/lib/businessRules', () => ({ getBusinessRule: m.rule }));
vi.mock('../src/modules/Moderation/moderation.service', () => ({ hiddenUrls: vi.fn(async () => new Set()), visibleUrl: vi.fn(async (u: string) => u) }));
vi.mock('../src/middlewares/auth', () => ({
  default: () => (req: any, _res: any, next: any) => {
    req.user = { id: 'viewer-1', role: 'CLIENT' };
    next();
  },
}));

import { DiscoveryRoutes } from '../src/modules/Discovery/discovery.route';
import { snapCoord, toTeaser } from '../src/modules/Discovery/discovery.service';
import { BUSINESS_RULE_DEFAULTS } from '../src/lib/businessRuleKeys';

const app = express();
app.use(express.json());
app.use('/', DiscoveryRoutes);

const MI = 1609.344;
const row = (id: string, mi: number, lat: number | null = 51.53, lng: number | null = -0.14) => ({
  id, creatorProfileId: `cp-${id}`, displayName: `Name ${id}`, handle: `handle-${id}`, avatarUrl: `https://img/${id}.jpg`,
  skills: ['Videographer'], distanceM: mi * MI, lat, lng, ratingAvg: 5, ratingCount: 2,
  online: false, featured: false, fromPriceCents: 4000, total: 1,
});
const near = '?lat=51.5&lng=-0.1';
const sqlOf = (i: number) => (m.queryRaw.mock.calls[i][0] as any).sql as string;

beforeEach(() => {
  vi.resetAllMocks();
  m.rule.mockImplementation(async (k: string) => ({ FREE_MAX_RADIUS_MI: 30, PLUS_MAX_RADIUS_MI: 0, TEASER_MAX_COUNT: 12 } as Record<string, number>)[k]);
  m.userFind.mockResolvedValue({ lat: 51.5, lng: -0.1 });
});

describe('teaser shape', () => {
  it('has only locked, blurredPhoto, role, distanceMi, lat, lng; coords snapped to 0.1 degree', () => {
    const t = toTeaser(row('secret', 42.4, 51.56, -0.14) as any);
    expect(t).toEqual({ locked: true, blurredPhoto: true, role: 'Videographer', distanceMi: 42, lat: 51.6, lng: -0.1 });
    const raw = JSON.stringify(t);
    for (const s of ['secret', 'Name', 'handle', 'img', 'cp-']) expect(raw).not.toContain(s);
  });

  it('snapCoord keeps null and rounds to one decimal', () => {
    expect(snapCoord(null)).toBeNull();
    expect(snapCoord(-77.26)).toBe(-77.3);
    expect(snapCoord(38.04)).toBe(38);
  });

  it('free user gets teasers over the API with snapped pins and no identity', async () => {
    m.isPlus.mockResolvedValue(false);
    m.queryRaw
      .mockResolvedValueOnce([]) // inside the free radius: none
      .mockResolvedValueOnce([{ n: 1n }]) // empty-city check: someone exists
      .mockResolvedValueOnce([row('far-1', 80, 52.21, 0.12), row('far-2', 120, null, null)]);
    const res = await request(app).get(`/creators${near}`);
    expect(res.status).toBe(200);
    const [a, b] = res.body.data.teasers;
    expect(Object.keys(a).sort()).toEqual(['blurredPhoto', 'distanceMi', 'lat', 'lng', 'locked', 'role']);
    expect(a).toMatchObject({ lat: 52.2, lng: 0.1 });
    expect(b).toMatchObject({ lat: null, lng: null });
    for (const t of res.body.data.teasers) for (const k of ['id', 'name', 'photoUrl', 'handle', 'creatorProfileId']) expect(t).not.toHaveProperty(k);
    expect(JSON.stringify(res.body.data.teasers)).not.toContain('52.21');
  });
});

describe('emptyCity', () => {
  it('true when no eligible creator exists at any distance', async () => {
    m.isPlus.mockResolvedValue(true);
    m.queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ n: 0n }]);
    const res = await request(app).get(`/creators${near}`);
    expect(res.body.data.emptyCity).toBe(true);
    const sql = sqlOf(1);
    expect(sql).not.toContain('ST_DWithin'); // any distance
    expect(sql).toContain('u."id" <>'); // viewer not counted
    expect(sql).toContain(`cp."status" = 'APPROVED'`);
  });

  it('false when none nearby but some beyond: free users get teasers', async () => {
    m.isPlus.mockResolvedValue(false);
    m.queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ n: 1n }]).mockResolvedValueOnce([row('far', 300)]);
    const res = await request(app).get(`/creators${near}`);
    expect(res.body.data.emptyCity).toBe(false);
    expect(res.body.data.teasers).toHaveLength(1);
  });

  it('false without an extra query when results exist, even far ones', async () => {
    m.isPlus.mockResolvedValue(true);
    m.queryRaw.mockResolvedValueOnce([row('a', 29)]);
    const res = await request(app).get(`/creators${near}`);
    expect(res.body.data.emptyCity).toBe(false);
    expect(m.queryRaw).toHaveBeenCalledTimes(1);
  });

  it('EMPTY_STATE_RADIUS_MI is gone from the defaults and never read', async () => {
    expect(BUSINESS_RULE_DEFAULTS).not.toHaveProperty('EMPTY_STATE_RADIUS_MI');
    m.isPlus.mockResolvedValue(true);
    m.queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ n: 0n }]);
    await request(app).get(`/creators${near}`);
    expect(m.rule.mock.calls.map((c) => c[0])).not.toContain('EMPTY_STATE_RADIUS_MI');
  });
});
