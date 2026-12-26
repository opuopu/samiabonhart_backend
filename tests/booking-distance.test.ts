import { beforeEach, describe, expect, it, vi } from 'vitest';

// Creator Requests rows: whole miles to the client's area, in-person only, never the points.

vi.mock('../src/lib/prisma', () => ({ prisma: { user: { findMany: vi.fn() } } }));

import { prisma } from '../src/lib/prisma';
import { creatorDistances } from '../src/modules/Booking/booking.distance';

const db = prisma as unknown as { user: { findMany: ReturnType<typeof vi.fn> } };

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findMany.mockResolvedValue([
    { id: 'cr', lat: 25.79, lng: -80.13, mapVisibility: 'EVERYONE' },
    { id: 'c1', lat: 25.77, lng: -80.19, mapVisibility: 'EVERYONE' },
    { id: 'c2', lat: 25.77, lng: -80.19, mapVisibility: 'BOOKED' },
    { id: 'c3', lat: null, lng: null, mapVisibility: 'EVERYONE' },
  ]);
});

describe('creator booking distance', () => {
  it('in-person bookings get whole miles; hidden or unknown areas and calls get none', async () => {
    const m = await creatorDistances('cr', [
      { id: 'b1', clientId: 'c1', format: 'IN_PERSON' },
      { id: 'b2', clientId: 'c2', format: 'IN_PERSON' },
      { id: 'b3', clientId: 'c3', format: 'IN_PERSON' },
      { id: 'b4', clientId: 'c1', format: 'VIDEO' },
    ]);
    expect(m.get('b1')).toBe(4);
    expect(m.get('b2')).toBeNull();
    expect(m.get('b3')).toBeNull();
    expect(m.has('b4')).toBe(false);
  });

  it('no in-person rows: no lookup', async () => {
    expect((await creatorDistances('cr', [{ id: 'b', clientId: 'c1', format: 'AUDIO' }])).size).toBe(0);
    expect(db.user.findMany).not.toHaveBeenCalled();
  });
});
