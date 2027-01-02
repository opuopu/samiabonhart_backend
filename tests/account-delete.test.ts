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
    authCode: { deleteMany: fn(), findFirst: fn(), create: fn(), update: fn(), updateMany: fn() },
    favorite: { deleteMany: fn() },
    inspirationItem: { deleteMany: fn() },
    attachment: { updateMany: fn() },
    notification: { deleteMany: fn() },
    profileView: { deleteMany: fn() },
    emptyStateSeen: { deleteMany: fn() },
    idempotencyKey: { deleteMany: fn() },
    creatorAccessRequest: { deleteMany: fn() },
    userGenre: { deleteMany: fn() },
    signupWaitlist: { deleteMany: fn() },
    creatorGenre: { deleteMany: fn() },
    dataExport: { updateMany: fn(), findUnique: fn(), deleteMany: fn() },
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
const plus = vi.hoisted(() => ({ currentPlan: vi.fn() }));
vi.mock('../src/lib/plus', () => plus);

const studio = vi.hoisted(() => ({ wipeStudio: vi.fn(), forgetStudioClient: vi.fn(), removeStudioFiles: vi.fn() }));
vi.mock('../src/modules/Studio/studio.account', () => studio);

const mail = vi.hoisted(() => ({ sendEmail: vi.fn() }));
vi.mock('../src/lib/email', () => mail);

import { hashCode } from '../src/modules/Auth/auth.utils';
import { deleteMyAccount, sendDeleteCode } from '../src/modules/User/user.account';

const NOW = new Date('2026-12-07T12:00:00Z');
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
  plus.currentPlan.mockResolvedValue({ tier: null, inStore: false });
  db.authCode.findFirst.mockResolvedValue(null);
  db.authCode.create.mockResolvedValue({ id: 'code1' });
  db.authCode.updateMany.mockResolvedValue({ count: 1 });
  mail.sendEmail.mockResolvedValue(true);
});

/** A Google or Apple account, with a live emailed code when one is given. */
const socialUser = (code?: string, attempts = 0) => {
  db.user.findUnique.mockResolvedValue({ id: 'u1', email: 'A@b.co', passwordHash: null, deletedAt: null });
  if (code) {
    db.authCode.findFirst.mockResolvedValue({
      id: 'code1', codeHash: hashCode('a@b.co', code), attempts, expiresAt: new Date(Date.now() + 60_000), createdAt: new Date(Date.now() - 120_000),
    });
  }
};

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'none';
  } catch (e) {
    return `${(e as any).statusCode}:${(e as any).code}`;
  }
};

describe('DELETE /users/me (AUTH-11)', () => {
  it('password user: the password is always needed, and a code does not replace it', async () => {
    expect(await codeOf(deleteMyAccount('u1', { password: 'nope' }, { now: NOW }))).toBe('403:WRONG_PASSWORD');
    expect(await codeOf(deleteMyAccount('u1', {}, { now: NOW }))).toBe('403:PASSWORD_REQUIRED');
    expect(await codeOf(deleteMyAccount('u1', { code: '123456' }, { now: NOW }))).toBe('403:PASSWORD_REQUIRED');
    expect(await codeOf(sendDeleteCode('u1'))).toBe('400:PASSWORD_REQUIRED');
    expect(mail.sendEmail).not.toHaveBeenCalled();
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('social user (no password): needs the emailed code', async () => {
    socialUser('123456');
    expect(await codeOf(deleteMyAccount('u1', {}, { now: NOW }))).toBe('403:CODE_REQUIRED');
    expect(await codeOf(deleteMyAccount('u1', { password: 'guess' }, { now: NOW }))).toBe('403:CODE_REQUIRED');
    expect(await codeOf(deleteMyAccount('u1', { code: '000000' }, { now: NOW }))).toBe('400:undefined');
    expect(db.authCode.update).toHaveBeenCalledWith({ where: { id: 'code1' }, data: { attempts: { increment: 1 } } });
    expect(db.user.update).not.toHaveBeenCalled();
    expect(await deleteMyAccount('u1', { code: '123456' }, { now: NOW })).toEqual({ deleted: true, hasActiveSubscription: false, subscriptionTier: null, storeSubscription: false });
    // Only a code made for deleting counts, not a sign-up or reset code.
    for (const [q] of db.authCode.findFirst.mock.calls) expect(q.where).toMatchObject({ email: 'a@b.co', purpose: 'DELETE_ACCOUNT' });
  });

  it('clears the sign-up area stamp and the waitlist row (ADR-0024)', async () => {
    await deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW });
    expect(db.user.update.mock.calls[0][0].data).toMatchObject({ signupAreaAt: null });
    expect(db.signupWaitlist.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
  });

  it('social user: five wrong tries close the code', async () => {
    socialUser('123456', 5);
    expect(await codeOf(deleteMyAccount('u1', { code: '123456' }, { now: NOW }))).toBe('429:undefined');
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('social user: a blocked deletion sends no code and does not use one up', async () => {
    socialUser('123456');
    db.booking.count.mockResolvedValue(1);
    expect(await codeOf(sendDeleteCode('u1'))).toBe('409:OPEN_BOOKING');
    expect(await codeOf(deleteMyAccount('u1', { code: '123456' }, { now: NOW }))).toBe('409:OPEN_BOOKING');
    expect(mail.sendEmail).not.toHaveBeenCalled();
    expect(db.authCode.updateMany).not.toHaveBeenCalled();
  });

  it('emails the code to the account address, and says so when the email fails', async () => {
    socialUser();
    plus.currentPlan.mockResolvedValue({ tier: 'PLUS', inStore: false });
    expect(await sendDeleteCode('u1')).toEqual({ email: 'A@b.co', subscriptionTier: 'PLUS', storeSubscription: false });
    expect(db.authCode.create.mock.calls[0][0].data).toMatchObject({ email: 'a@b.co', purpose: 'DELETE_ACCOUNT' });
    expect(mail.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'a@b.co', subject: 'Your code to delete your Makora account' }));
    mail.sendEmail.mockResolvedValue(false);
    expect(await codeOf(sendDeleteCode('u1'))).toBe('502:undefined');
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
    expect(out).toEqual({ deleted: true, hasActiveSubscription: false, subscriptionTier: null, storeSubscription: false });
    expect(storage.deleteUserObjects).toHaveBeenCalledWith('u1');
    expect(order).toEqual(['db', 's3']);
  });

  it('no storage call when the delete is refused', async () => {
    db.booking.count.mockResolvedValueOnce(1);
    await codeOf(deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW }));
    expect(storage.deleteUserObjects).not.toHaveBeenCalled();
  });

  it('tells the app when a store subscription is still active', async () => {
    plus.currentPlan.mockResolvedValue({ tier: 'STUDIO', inStore: true });
    const out = await deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW });
    expect(out).toEqual({ deleted: true, hasActiveSubscription: true, subscriptionTier: 'STUDIO', storeSubscription: true });
    expect(plus.currentPlan).toHaveBeenCalledWith('u1', NOW);
  });

  it('an already deleted user is not found', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'u1', deletedAt: NOW });
    expect(await codeOf(deleteMyAccount('u1', { password: 'x' }))).toBe('404:undefined');
  });
});

it('a copy of the data ends with the account, in the same transaction', async () => {
  await deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW });
  expect(db.dataExport.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1' }, data: { status: 'FAILED', expiresAt: NOW } });
});

it('files sent in chats, tickets and reports lose their address and name', async () => {
  await deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW });
  expect(db.attachment.updateMany).toHaveBeenCalledWith({ where: { ownerId: 'u1' }, data: { status: 'REMOVED', name: 'Deleted file' } });
  expect(storage.deleteUserObjects).toHaveBeenCalledWith('u1');
});
