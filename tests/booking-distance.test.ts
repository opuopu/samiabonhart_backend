import { beforeEach, describe, expect, it, vi } from 'vitest';

// Creator Requests rows: whole miles to the client's area and its city, in-person only, never the points.

vi.mock('../src/lib/prisma', () => ({ prisma: { user: { findMany: vi.fn() }, city: { findMany: vi.fn() } } }));

import { prisma } from '../src/lib/prisma';
import { clientAreas } from '../src/modules/Booking/booking.distance';

const db = prisma as unknown as Record<'user' | 'city', { findMany: ReturnType<typeof vi.fn> }>;

beforeEach(() => {
  vi.clearAllMocks();
  db.city.findMany.mockResolvedValue([
    { name: 'Miami', label: null, lat: 25.76, lng: -80.19, signupOpen: true, signupRadiusMi: 50 },
    { name: 'New York', label: null, lat: 40.71, lng: -74.01, signupOpen: true, signupRadiusMi: 50 },
  ]);
  db.user.findMany.mockResolvedValue([
    { id: 'cr', lat: 25.79, lng: -80.13, mapVisibility: 'EVERYONE' },
    { id: 'c1', lat: 25.77, lng: -80.19, mapVisibility: 'EVERYONE' },
    { id: 'c2', lat: 25.77, lng: -80.19, mapVisibility: 'BOOKED' },
    { id: 'c3', lat: null, lng: null, mapVisibility: 'EVERYONE' },
  ]);
});

describe('creator booking distance', () => {
  it('in-person bookings get whole miles and the city; hidden or unknown areas and calls get none', async () => {
    const m = await clientAreas('cr', [
      { id: 'b1', clientId: 'c1', format: 'IN_PERSON' },
      { id: 'b2', clientId: 'c2', format: 'IN_PERSON' },
      { id: 'b3', clientId: 'c3', format: 'IN_PERSON' },
      { id: 'b4', clientId: 'c1', format: 'VIDEO' },
    ]);
    expect(m.get('b1')).toEqual({ distanceMi: 4, areaName: 'Miami' });
    expect(m.get('b2')).toEqual({ distanceMi: null, areaName: null });
    expect(m.get('b3')).toEqual({ distanceMi: null, areaName: null });
    expect(m.has('b4')).toBe(false);
  });

  it('no in-person rows: no lookup', async () => {
    expect((await clientAreas('cr', [{ id: 'b', clientId: 'c1', format: 'AUDIO' }])).size).toBe(0);
    expect(db.user.findMany).not.toHaveBeenCalled();
  });
});
