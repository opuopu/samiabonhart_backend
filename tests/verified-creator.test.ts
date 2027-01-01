import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  creatorProfile: { findUnique: vi.fn(), update: vi.fn() },
  booking: { findUnique: vi.fn(), findMany: vi.fn() },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));

import app from '../src/app';

const token = jwt.sign({ id: 'u1', email: 'k@x.test', role: 'CREATOR' }, 'test-secret');
const asUser = (u: Record<string, unknown>) =>
  db.user.findUnique.mockResolvedValue({ id: 'u1', email: 'k@x.test', role: 'CREATOR', deletedAt: null, creatorAccessAt: new Date(), ...u });
const LIVE = { status: 'APPROVED', idStatus: 'VERIFIED', payoutReady: true, marketOpen: true };
const unverified = { idStatus: 'NONE', blueCheck: false };
const verified = { idStatus: 'VERIFIED', blueCheck: true };

beforeEach(() => {
  vi.clearAllMocks();
  db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1', userId: 'u1', ...LIVE });
  db.creatorProfile.update.mockImplementation(async ({ data }: { data: object }) => ({ id: 'c1', ...data }));
  db.booking.findUnique.mockResolvedValue(null);
  db.booking.findMany.mockResolvedValue([]);
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
});

const goOnline = (online: boolean) =>
  request(app).patch('/api/v1/creator/me/online').set('Authorization', token).send({ online });

describe('VER-04: only verified creators go online or accept', () => {
  it('unverified creator cannot go online', async () => {
    asUser(unverified);
    expect((await goOnline(true)).status).toBe(403);
    expect(db.creatorProfile.update).not.toHaveBeenCalled();
  });

  it('unverified creator can still go offline', async () => {
    asUser(unverified);
    expect((await goOnline(false)).status).toBe(200);
  });

  it('verified creator can go online', async () => {
    asUser(verified);
    expect((await goOnline(true)).status).toBe(200);
    expect(db.creatorProfile.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'c1', ...LIVE }, data: expect.objectContaining({ online: true, availableUntil: expect.any(Date), onlineOffReason: null }) }));
  });

  it.each([['status', 'PENDING'], ['idStatus', 'NONE'], ['payoutReady', false], ['marketOpen', false]])('not live (%s): 403 CREATOR_NOT_LIVE, going offline still works', async (key, value) => {
    asUser(key === 'idStatus' ? unverified : verified);
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1', userId: 'u1', ...LIVE, [key]: value });
    const res = await goOnline(true);
    expect([res.status, res.body.code]).toEqual([403, 'CREATOR_NOT_LIVE']);
    expect(db.creatorProfile.update).not.toHaveBeenCalled();
    expect((await goOnline(false)).status).toBe(200);
  });

  it('online cannot be set through the profile update', async () => {
    asUser(unverified);
    const res = await request(app).patch('/api/v1/creator/me').set('Authorization', token).send({ online: true });
    expect(res.status).toBe(400);
    expect(db.creatorProfile.update).not.toHaveBeenCalled();
  });

  it('unverified creator cannot accept; verified one reaches the booking', async () => {
    asUser(unverified);
    const denied = await request(app).post('/api/v1/bookings/b1/accept').set('Authorization', token);
    expect(denied.status).toBe(403);
    expect(db.booking.findUnique).not.toHaveBeenCalled();
    asUser(verified);
    const passed = await request(app).post('/api/v1/bookings/b1/accept').set('Authorization', token);
    expect(passed.status).toBe(404); // past the guard; booking does not exist
  });
});
