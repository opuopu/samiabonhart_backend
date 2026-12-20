import bcryptJs from 'bcryptjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => {
  const fn = () => vi.fn();
  const d: any = {
    user: { findUnique: fn(), update: fn() },
    creatorProfile: { findUnique: fn(), update: fn() },
    booking: { count: fn() },
    ledgerEntry: { count: fn() },
    refreshToken: { updateMany: fn() },
    device: { deleteMany: fn() },
    authCode: { deleteMany: fn() },
    favorite: { deleteMany: fn() },
    inspirationItem: { deleteMany: fn() },
    notification: { deleteMany: fn() },
    profileView: { deleteMany: fn() },
    emptyStateSeen: { deleteMany: fn() },
    idempotencyKey: { deleteMany: fn() },
    creatorAccessRequest: { deleteMany: fn() },
    userGenre: { deleteMany: fn() },
    creatorGenre: { deleteMany: fn() },
    offer: { updateMany: fn() },
    portfolioItem: { deleteMany: fn() },
    subscription: { findFirst: fn(), updateMany: fn() },
    creatorAccessRedemption: { deleteMany: fn() },
    auditLog: { create: fn() },
    $executeRaw: fn(),
  };
  d.$transaction = vi.fn(async (cb: (tx: any) => unknown) => cb(d));
  return d;
});
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
const storage = vi.hoisted(() => ({ deleteUserObjects: vi.fn() }));
vi.mock('../src/modules/Upload/upload.service', () => storage);
const plus = vi.hoisted(() => ({ isPlus: vi.fn() }));
vi.mock('../src/lib/plus', () => plus);

import { deleteMyAccount, tokenIssuedAt } from '../src/modules/User/user.account';

const NOW = new Date('2026-12-07T12:00:00Z');
const nowSec = NOW.getTime() / 1000;
let hash: string;

beforeEach(async () => {
  vi.clearAllMocks();
  hash ??= await bcryptJs.hash('right-pass', 4);
  db.user.findUnique.mockResolvedValue({ id: 'u1', email: 'a@b.co', passwordHash: hash, deletedAt: null });
  db.creatorProfile.findUnique.mockResolvedValue(null);
  db.booking.count.mockResolvedValue(0);
  db.ledgerEntry.count.mockResolvedValue(0);
  db.subscription.updateMany.mockResolvedValue({ count: 0 });
  db.creatorAccessRedemption.deleteMany.mockResolvedValue({ count: 0 });
  storage.deleteUserObjects.mockResolvedValue(0);
  plus.isPlus.mockResolvedValue(false);
});

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'none';
  } catch (e) {
    return `${(e as any).statusCode}:${(e as any).code}`;
  }
};

describe('DELETE /users/me (AUTH-11)', () => {
  it('password user: wrong password is refused, no password and an old token asks to re-auth', async () => {
    expect(await codeOf(deleteMyAccount('u1', { password: 'nope' }, { now: NOW }))).toBe('403:WRONG_PASSWORD');
    expect(await codeOf(deleteMyAccount('u1', {}, { now: NOW, tokenIssuedAt: nowSec - 3600 }))).toBe('403:REAUTH_REQUIRED');
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('social user (no password) may delete right after signing in', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'u1', email: 'a@b.co', passwordHash: null, deletedAt: null });
    expect(await codeOf(deleteMyAccount('u1', {}, { now: NOW, tokenIssuedAt: nowSec - 3600 }))).toBe('403:REAUTH_REQUIRED');
    expect(await deleteMyAccount('u1', {}, { now: NOW, tokenIssuedAt: nowSec - 60 })).toEqual({ deleted: true, hasActiveSubscription: false });
  });

  it('blocks with an open booking or a pending payout', async () => {
    db.booking.count.mockResolvedValueOnce(1);
    expect(await codeOf(deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW }))).toBe('409:OPEN_BOOKING');
    db.ledgerEntry.count.mockResolvedValueOnce(2);
    expect(await codeOf(deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW }))).toBe('409:PENDING_PAYOUT');
    expect(db.user.update).not.toHaveBeenCalled();
    // Creator side gets the same block as leaving (ADR-0015).
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1', userId: 'u1', status: 'APPROVED' });
    db.booking.count.mockResolvedValueOnce(1);
    expect(await codeOf(deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW }))).toBe('409:CREATOR_LEAVE_BLOCKED');
    expect(db.booking.count.mock.calls.at(-1)[0].where.creatorId).toBe('c1');
  });

  it('anonymises personal data, revokes tokens and devices', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1' });
    await deleteMyAccount('u1', { password: 'right-pass', reason: 'Not using it' }, { now: NOW });
    const data = db.user.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ email: 'deleted-u1@deleted.invalid', passwordHash: null, appleSub: null, googleSub: null, birthday: null, avatarUrl: null, lat: null, lng: null, deletedAt: NOW });
    expect(data.handle).toMatch(/^deleted_/);
    expect(db.$executeRaw).toHaveBeenCalled();
    expect(db.refreshToken.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', revokedAt: null }, data: { revokedAt: NOW } });
    expect(db.device.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(db.authCode.deleteMany).toHaveBeenCalledWith({ where: { email: 'a@b.co' } });
    expect(db.creatorProfile.update.mock.calls[0][0].data).toMatchObject({ status: 'LEFT', leftAt: NOW, online: false, featured: false, trusted: false, bio: '' });
    expect(db.offer.updateMany).toHaveBeenCalledWith({ where: { creatorId: 'c1' }, data: { active: false } });
    expect(db.portfolioItem.deleteMany).toHaveBeenCalled();
    expect(db.userGenre.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(db.creatorGenre.deleteMany).toHaveBeenCalledWith({ where: { creatorId: 'c1' } });
  });

  it('removes stored media after the DB work; a storage failure does not block', async () => {
    const order: string[] = [];
    db.$transaction.mockImplementationOnce(async (cb: (tx: any) => unknown) => { order.push('db'); return cb(db); });
    storage.deleteUserObjects.mockImplementationOnce(async () => { order.push('s3'); throw new Error('S3 down'); });
    const out = await deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW });
    expect(out).toEqual({ deleted: true, hasActiveSubscription: false });
    expect(storage.deleteUserObjects).toHaveBeenCalledWith('u1');
    expect(order).toEqual(['db', 's3']);
  });

  it('no storage call when the delete is refused', async () => {
    db.booking.count.mockResolvedValueOnce(1);
    await codeOf(deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW }));
    expect(storage.deleteUserObjects).not.toHaveBeenCalled();
  });

  it('tells the app when a store subscription is still active', async () => {
    plus.isPlus.mockResolvedValue(true);
    const out = await deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW });
    expect(out).toEqual({ deleted: true, hasActiveSubscription: true });
    expect(plus.isPlus).toHaveBeenCalledWith('u1', NOW);
  });

  it('an already deleted user is not found', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'u1', deletedAt: NOW });
    expect(await codeOf(deleteMyAccount('u1', { password: 'x' }))).toBe('404:undefined');
  });

  it('reads iat from the bearer token', () => {
    const payload = Buffer.from(JSON.stringify({ id: 'u1', iat: 123 })).toString('base64url');
    expect(tokenIssuedAt(`Bearer h.${payload}.s`)).toBe(123);
    expect(tokenIssuedAt(undefined)).toBeUndefined();
    expect(tokenIssuedAt('Bearer junk')).toBeUndefined();
  });
});
