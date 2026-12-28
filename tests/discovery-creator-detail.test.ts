import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ userFind: vi.fn(), userFindFirst: vi.fn(), isPlus: vi.fn() }));

vi.mock('../src/lib/prisma', () => ({
  prisma: { user: { findUnique: m.userFind, findFirst: m.userFindFirst }, block: { findFirst: vi.fn(async () => null) } },
}));
vi.mock('../src/lib/plus', () => ({ isPlus: m.isPlus }));
vi.mock('../src/lib/businessRules', () => ({ getBusinessRule: vi.fn(async () => 30) }));
vi.mock('../src/modules/Moderation/moderation.service', () => ({ visibleUrl: vi.fn(async (u: string | null) => u), hiddenUrls: vi.fn(async () => new Set()) }));

import { DiscoveryService } from '../src/modules/Discovery/discovery.service';

// More than the query asks for, to prove private fields are never passed on.
const creator = (over: object = {}) => ({
  id: 'c1', handle: 'ana', displayName: 'Anastasia Legal', email: 'ana@private.test', phone: '+15550001111', avatarUrl: null,
  blueCheck: true, lat: 38.95, lng: -77.21, mapVisibility: 'EVERYONE', ...over,
  creator: {
    id: 'cp1', displayName: 'Ana', bio: '', city: 'McLean', skills: ['Photo'], languages: ['English', 'Spanish'], profileStyle: 'dusk', level: null,
    online: false, availableUntil: null, ratingSum: 0, ratingCount: 0, completedCount: 0, trusted: false, offers: [],
  },
});

beforeEach(() => {
  m.isPlus.mockResolvedValue(false);
  m.userFind.mockResolvedValue({ lat: 38.9, lng: -77.2 });
  m.userFindFirst.mockResolvedValue(creator());
});

describe('GET /creators/:id detail', () => {
  it('returns blue check, handle, whole-mile distance, languages and style', async () => {
    const c = await DiscoveryService.getCreator('viewer', 'c1');
    expect(c).toMatchObject({ handle: 'ana', blueCheck: true, distanceMi: 3, languages: ['English', 'Spanish'], profileStyle: 'dusk' });
  });

  it('never returns the position, email, phone or legal name, and never asks for the private ones', async () => {
    const c = await DiscoveryService.getCreator('viewer', 'c1');
    for (const k of ['lat', 'lng', 'location', 'email', 'phone', 'displayName']) expect(c).not.toHaveProperty(k);
    const raw = JSON.stringify(c);
    for (const s of ['38.95', '77.21', 'private.test', '5550001111', 'Legal']) expect(raw).not.toContain(s);
    const { select } = m.userFindFirst.mock.calls[0][0];
    expect(select).not.toHaveProperty('email');
    expect(select).not.toHaveProperty('phone');
  });

  it('gives only a city-level area (0.1 degree) for the profile map, and none when the creator hides it', async () => {
    expect((await DiscoveryService.getCreator('viewer', 'c1')).area).toEqual({ lat: 39, lng: -77.2 });
    m.userFindFirst.mockResolvedValue(creator({ mapVisibility: 'NOBODY' }));
    expect((await DiscoveryService.getCreator('viewer', 'c1')).area).toBeNull();
    m.userFindFirst.mockResolvedValue(creator({ lat: null, lng: null }));
    expect((await DiscoveryService.getCreator('viewer', 'c1')).area).toBeNull();
  });

  it('shows 1 mile at the least, so a very close creator is not pinned down', async () => {
    m.userFindFirst.mockResolvedValue(creator({ lat: 38.9, lng: -77.2 }));
    expect((await DiscoveryService.getCreator('viewer', 'c1')).distanceMi).toBe(1);
  });

  it('distance is null without both positions and on your own profile; Plus gets it at any range', async () => {
    m.userFind.mockResolvedValue({ lat: null, lng: null });
    expect((await DiscoveryService.getCreator('viewer', 'c1')).distanceMi).toBeNull();
    expect((await DiscoveryService.getCreator('c1', 'c1')).distanceMi).toBeNull();
    m.isPlus.mockResolvedValue(true);
    m.userFind.mockResolvedValue({ lat: 40.7, lng: -74 });
    expect((await DiscoveryService.getCreator('viewer', 'c1')).distanceMi).toBeGreaterThan(150);
  });
});
