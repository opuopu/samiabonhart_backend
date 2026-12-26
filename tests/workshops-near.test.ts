import { beforeEach, describe, expect, it, vi } from 'vitest';

// GET /workshops?near=1: only workshops whose host is within WORKSHOP_NEAR_MI of the viewer's area.

vi.mock('../src/lib/prisma', () => ({ prisma: { user: { findUnique: vi.fn() }, workshop: { findMany: vi.fn() } } }));

import { prisma } from '../src/lib/prisma';
import { listWorkshops } from '../src/modules/Workshop/workshop.service';

const db = prisma as unknown as { user: { findUnique: ReturnType<typeof vi.fn> }; workshop: { findMany: ReturnType<typeof vi.fn> } };
const row = (id: string, lat: number | null, lng: number | null, mapVisibility = 'EVERYONE') => ({
  id, hostId: `h-${id}`, title: id, startsAt: new Date(), durationMin: 60, priceCents: 0, seats: 10, placeText: 'Park', learn: [], cancelledAt: null,
  host: { id: `h-${id}`, displayName: 'Host', handle: 'host', avatarUrl: null, lat, lng, mapVisibility },
  _count: { enrolments: 2 },
});

beforeEach(() => {
  vi.clearAllMocks();
  // Miami Beach viewer; one host nearby (~4 mi), one in Orlando (~200 mi), one with no area.
  db.workshop.findMany.mockResolvedValue([row('near', 25.77, -80.19), row('far', 28.54, -81.38), row('none', null, null), row('hidden', 25.8, -80.2, 'NOBODY')]);
});

describe('workshops near you', () => {
  it('keeps only nearby hosts and never returns the host point', async () => {
    db.user.findUnique.mockResolvedValue({ lat: 25.79, lng: -80.13 });
    const list = await listWorkshops('viewer', { near: true });
    expect(list.map((w) => w.id)).toEqual(['near', 'hidden']);
    expect(list[0]).toMatchObject({ distanceMi: 4, seatsLeft: 8 });
    expect(list[0].host).toEqual({ id: 'h-near', displayName: 'Host', handle: 'host', avatarUrl: null });
    expect(list[1].distanceMi).toBeNull();
  });

  it('without near: every upcoming workshop, with distance where known', async () => {
    db.user.findUnique.mockResolvedValue({ lat: 25.79, lng: -80.13 });
    const list = await listWorkshops('viewer');
    expect(list).toHaveLength(4);
    expect(list.find((w) => w.id === 'none')?.distanceMi).toBeNull();
    expect(list.find((w) => w.id === 'far')?.distanceMi).toBeGreaterThan(100);
  });

  it('a viewer with no saved area sees all workshops even with near', async () => {
    db.user.findUnique.mockResolvedValue({ lat: null, lng: null });
    const list = await listWorkshops('viewer', { near: true });
    expect(list).toHaveLength(4);
    expect(list.every((w) => w.distanceMi === null)).toBe(true);
  });
});
