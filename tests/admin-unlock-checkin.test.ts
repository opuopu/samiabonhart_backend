import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

const db = vi.hoisted(() => {
  const model = (...fns: string[]) => Object.fromEntries(fns.map((f) => [f, vi.fn()]));
  return {
    user: model('findUnique'),
    adminUser: model('findUnique'),
    auditLog: model('create', 'count'),
    booking: model('findUnique', 'updateMany'),
    creatorProfile: model('findMany', 'count'),
    $transaction: vi.fn(),
  } as Record<string, any>;
});
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/businessRules', () => ({ getBusinessRule: vi.fn(async () => 3), clearBusinessRuleCache: vi.fn() }));

import app from '../src/app';

const unlock = (role = 'ADMIN') =>
  request(app).post('/api/v1/admin/bookings/b1/unlock-checkin').set('Authorization', jwt.sign({ email: 's@x.test', role, id: `u-${role}`, mfa: 1000 }, 'test-secret')).send({});
const lockedAt = new Date('2026-01-01T10:00:00Z');
const booking = (o: object = {}) => db.booking.findUnique.mockResolvedValue({ status: 'ON_THE_WAY', codeAttempts: 3, checkInLockedAt: lockedAt, ...o });
const nothingWritten = () => {
  expect(db.booking.updateMany).not.toHaveBeenCalled();
  expect(db.auditLog.create).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.user.findUnique.mockImplementation(async ({ where }: any) => ({ id: where.id, email: 's@x.test', role: String(where.id).slice(2), deletedAt: null }));
  db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'ADMIN', totpEnabledAt: new Date(1000) });
  db.booking.updateMany.mockResolvedValue({ count: 1 });
  booking();
});

describe('POST /admin/bookings/:id/unlock-checkin', () => {
  it('is 403 for SUPPORT staff and for app users', async () => {
    db.adminUser.findUnique.mockResolvedValue({ id: 'a2', role: 'SUPPORT', totpEnabledAt: new Date(1000) });
    expect((await unlock()).status).toBe(403);
    expect((await unlock('CLIENT')).status).toBe(403);
    expect((await unlock('CREATOR')).status).toBe(403);
    nothingWritten();
  });

  it('is 404 for an unknown booking', async () => {
    db.booking.findUnique.mockResolvedValue(null);
    expect((await unlock()).status).toBe(404);
  });

  it('is 409 when not locked', async () => {
    booking({ codeAttempts: 2, checkInLockedAt: null });
    expect((await unlock()).status).toBe(409);
    nothingWritten();
  });

  it.each(['REQUESTED', 'STARTED', 'DISPUTED', 'RELEASED', 'CANCELLED_BY_CLIENT'])('is 409 when the booking is %s', async (status) => {
    booking({ status });
    expect((await unlock()).status).toBe(409);
    nothingWritten();
  });

  it('resets the attempts and the lock, and writes the audit entry', async () => {
    expect((await unlock()).status).toBe(200);
    expect(db.booking.updateMany).toHaveBeenCalledWith({
      where: { id: 'b1', status: 'ON_THE_WAY', codeAttempts: 3, checkInLockedAt: lockedAt },
      data: { codeAttempts: 0, checkInLockedAt: null },
    });
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
    expect(db.auditLog.create.mock.calls[0][0].data).toMatchObject({ adminId: 'a1', action: 'CHECKIN_UNLOCK', target: 'booking:b1', meta: { codeAttempts: 3 } });
  });

  it('is 409 with no audit entry when the booking changed at the same moment', async () => {
    db.booking.updateMany.mockResolvedValue({ count: 0 });
    expect((await unlock()).status).toBe(409);
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('GET /admin/verifications', () => {
  it('asks for active prices with display fields only, and returns them', async () => {
    const offers = [{ id: 'o1', title: 'Portrait', mode: 'FORME', durationMin: 60, priceCents: 5000, currency: 'usd' }];
    db.creatorProfile.findMany.mockResolvedValue([{ id: 'c1', bio: 'Hi', portfolio: [], offers, user: {} }]);
    db.creatorProfile.count.mockResolvedValue(1);
    const r = await request(app).get('/api/v1/admin/verifications').set('Authorization', jwt.sign({ email: 's@x.test', role: 'ADMIN', id: 'u-ADMIN', mfa: 1000 }, 'test-secret'));
    expect(r.status).toBe(200);
    expect(r.body.data[0].offers).toEqual(offers);
    const { include } = db.creatorProfile.findMany.mock.calls[0][0];
    expect(include.offers.where).toEqual({ active: true, kind: { not: 'CHAT' } });
    expect(Object.keys(include.offers.select).sort()).toEqual(['currency', 'durationMin', 'id', 'mode', 'priceCents', 'title']);
    for (const k of ['lat', 'lng', 'lastLat', 'lastLng', 'passwordHash']) expect(include.user.select).not.toHaveProperty(k);
  });
});
