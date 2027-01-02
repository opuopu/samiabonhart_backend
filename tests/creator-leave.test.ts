import bcryptJs from 'bcryptjs';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

const h = vi.hoisted(() => ({ db: {} as Record<string, any> }));
// Studio has its own tests.
vi.mock('../src/modules/Studio/studio.account', () => ({ wipeStudio: vi.fn(), forgetStudioClient: vi.fn(), removeStudioFiles: vi.fn() }));
vi.mock('../src/lib/prisma', () => ({
  prisma: new Proxy({}, { get: (_t, k: string) => h.db[k] }),
}));
vi.mock('../src/lib/businessRules', () => ({ getBusinessRule: vi.fn(), clearBusinessRuleCache: vi.fn() }));
const storage = vi.hoisted(() => ({ deleteUserObjects: vi.fn() }));
vi.mock('../src/modules/Upload/upload.service', () => storage);

import { table } from './booking/fakes';
import app from '../src/app';
import { deleteMyAccount } from '../src/modules/User/user.account';
import { leaveMakora } from '../src/modules/CreatorProfile/creatorProfile.leave';

const NOW = new Date('2026-12-13T12:00:00Z');
const later = new Date('2027-06-01T00:00:00Z');

/** Subscriptions need `OR` on periodEnd, which the shared fake table does not read. */
function subscriptions() {
  const t = table('subscription');
  const live = (r: any, w: any) => {
    const { OR, ...rest } = w ?? {};
    const okEnd = !OR || r.periodEnd == null || r.periodEnd > NOW;
    return okEnd && t.rows.includes(r) && Object.entries(rest).every(([k, v]: [string, any]) =>
      v && typeof v === 'object' && 'in' in v ? v.in.includes(r[k]) : r[k] === v);
  };
  return {
    rows: t.rows,
    create: t.create,
    async findMany({ where }: any) { return t.rows.filter((r) => live(r, where)); },
    async findFirst({ where }: any) { return t.rows.find((r) => live(r, where)) ?? null; },
    async updateMany({ where, data }: any) {
      const hit = t.rows.filter((r) => live(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
  };
}

function freshDb() {
  const db: Record<string, any> = {
    user: table('user'),
    creatorProfile: table('creatorProfile'),
    booking: table('booking'),
    ledgerEntry: table('ledgerEntry'),
    subscription: subscriptions(),
    creatorAccessRedemption: table('creatorAccessRedemption'),
    auditLog: table('auditLog'),
    adminUser: table('adminUser'),
    studioProfile: table('studioProfile'),
    studioInvoice: table('studioInvoice'),
    studioBookingRequest: table('studioBookingRequest'),
  };
  for (const m of ['refreshToken', 'device', 'authCode', 'favorite', 'inspirationItem', 'notification', 'profileView',
    'emptyStateSeen', 'idempotencyKey', 'creatorAccessRequest', 'offer', 'portfolioItem', 'userGenre', 'signupWaitlist', 'creatorGenre', 'attachment', 'dataExport']) db[m] = table(m);
  db.$executeRaw = vi.fn();
  db.$transaction = vi.fn(async (cb: (tx: any) => unknown) => cb(db));
  return db;
}

const seed = async () => {
  const db = h.db;
  await db.user.create({ data: { id: 'u1', email: 'c@x.test', role: 'BOTH', deletedAt: null, creatorAccessAt: NOW, handle: 'cara', passwordHash: bcryptJs.hashSync('right-pass', 4) } });
  await db.creatorProfile.create({ data: { id: 'c1', userId: 'u1', displayName: 'Cara', status: 'APPROVED', featured: true, trusted: true, online: true, leftAt: null } });
  await db.creatorAccessRedemption.create({ data: { userId: 'u1', codeId: 'code1' } });
  await db.subscription.create({ data: { id: 's1', userId: 'u1', store: 'COMP', grantedById: null, status: 'ACTIVE', periodEnd: later } });
};

const token = (id: string, role: string) => jwt.sign({ id, role, email: `${id}@x.test`, mfa: 1000 }, 'test-secret');
const api = '/api/v1';
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'none';
  } catch (e) {
    return `${(e as any).statusCode}:${(e as any).code}:${(e as any).data?.blockReason}`;
  }
};

beforeEach(async () => {
  h.db = freshDb();
  storage.deleteUserObjects.mockResolvedValue(0);
  await seed();
});

describe('GET /creator/me/leave-check', () => {
  it('can leave: lists what is lost', async () => {
    const res = await request(app).get(`${api}/creator/me/leave-check`).set('Authorization', token('u1', 'BOTH'));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ canLeave: true, blockReason: null, losses: { featured: true, trusted: true, agencyPlus: true }, studio: { active: false, openInvoices: 0 } });
  });

  it('tells about a Studio plan in the store and invoices that can still be paid', async () => {
    await h.db.subscription.create({ data: { userId: 'u1', store: 'APPLE', tier: 'STUDIO', status: 'ACTIVE', periodEnd: later } });
    for (const status of ['DRAFT', 'SENT', 'PARTIAL', 'PAID', 'VOID']) await h.db.studioInvoice.create({ data: { creatorId: 'c1', status } });
    await h.db.studioInvoice.create({ data: { creatorId: 'other', status: 'SENT' } });
    const res = await request(app).get(`${api}/creator/me/leave-check`).set('Authorization', token('u1', 'BOTH'));
    expect(res.body.data).toMatchObject({ canLeave: true, studio: { active: true, openInvoices: 2 } });
  });

  it('an admin-granted COMP Plus is not an agency perk', async () => {
    h.db.subscription.rows[0].grantedById = 'admin1';
    const res = await request(app).get(`${api}/creator/me/leave-check`).set('Authorization', token('u1', 'BOTH'));
    expect(res.body.data.losses.agencyPlus).toBe(false);
  });

  it('blocked by a booking that is not final (e.g. DELIVERED)', async () => {
    await h.db.booking.create({ data: { creatorId: 'c1', clientId: 'x', status: 'DELIVERED' } });
    await h.db.booking.create({ data: { creatorId: 'c1', clientId: 'x', status: 'RELEASED' } });
    const res = await request(app).get(`${api}/creator/me/leave-check`).set('Authorization', token('u1', 'BOTH'));
    expect(res.body.data).toMatchObject({ canLeave: false, blockReason: 'ACTIVE_BOOKINGS' });
  });

  it('blocked by money still owed (scheduled transfer)', async () => {
    await h.db.ledgerEntry.create({ data: { userId: 'u1', kind: 'TRANSFER', status: 'SCHEDULED', amountCents: 900 } });
    const res = await request(app).get(`${api}/creator/me/leave-check`).set('Authorization', token('u1', 'BOTH'));
    expect(res.body.data).toMatchObject({ canLeave: false, blockReason: 'PENDING_PAYOUT' });
  });
});

describe('POST /creator/me/leave', () => {
  it('409 CREATOR_LEAVE_BLOCKED with the reason; nothing changes', async () => {
    await h.db.booking.create({ data: { creatorId: 'c1', clientId: 'x', status: 'ACCEPTED' } });
    const res = await request(app).post(`${api}/creator/me/leave`).set('Authorization', token('u1', 'BOTH'));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CREATOR_LEAVE_BLOCKED');
    expect(res.body.data).toEqual({ blockReason: 'ACTIVE_BOOKINGS' });
    expect(h.db.creatorProfile.rows[0].status).toBe('APPROVED');
  });

  it('leaves: hidden, badges off, agency Plus ended, access cleared, records kept, audited', async () => {
    await h.db.booking.create({ data: { creatorId: 'c1', clientId: 'x', status: 'RELEASED' } });
    await h.db.ledgerEntry.create({ data: { userId: 'u1', kind: 'TRANSFER', status: 'DONE', amountCents: 900 } });
    const res = await request(app).post(`${api}/creator/me/leave`).set('Authorization', token('u1', 'BOTH'));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('LEFT');
    expect(res.body.data.leftAt).toBeTruthy();
    expect(h.db.creatorProfile.rows[0]).toMatchObject({ status: 'LEFT', featured: false, trusted: false, online: false });
    expect(h.db.subscription.rows[0]).toMatchObject({ status: 'CANCELLED' });
    expect(h.db.user.rows[0].creatorAccessAt).toBeNull();
    expect(h.db.user.rows[0].deletedAt).toBeNull();
    expect(h.db.creatorAccessRedemption.rows).toHaveLength(0);
    expect(h.db.booking.rows).toHaveLength(1);
    expect(h.db.ledgerEntry.rows).toHaveLength(1);
    expect(h.db.auditLog.rows).toEqual([expect.objectContaining({ adminId: null, action: 'CREATOR_LEFT', target: 'creator:c1' })]);
  });

  it('double tap is safe: one change, same answer twice', async () => {
    const [a, b] = await Promise.all([leaveMakora('u1', NOW), leaveMakora('u1', NOW)]);
    expect(a).toEqual({ status: 'LEFT', leftAt: NOW });
    expect(b).toEqual({ status: 'LEFT', leftAt: NOW });
    expect(h.db.auditLog.rows).toHaveLength(1);
    expect(await leaveMakora('u1', later)).toEqual({ status: 'LEFT', leftAt: NOW });
  });

  it('404 without a creator profile', async () => {
    h.db.creatorProfile.rows.length = 0;
    expect(await codeOf(leaveMakora('u1', NOW))).toBe('404:undefined:undefined');
  });
});

describe('DELETE /users/me for a creator', () => {
  it('same block as leaving', async () => {
    await h.db.ledgerEntry.create({ data: { userId: 'u1', kind: 'PAYOUT', status: 'PROCESSING', amountCents: 900 } });
    expect(await codeOf(deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW }))).toBe('409:CREATOR_LEAVE_BLOCKED:PENDING_PAYOUT');
    expect(h.db.user.rows[0].deletedAt).toBeNull();
  });

  it('records leftAt and the same losses before deleting', async () => {
    await deleteMyAccount('u1', { password: 'right-pass' }, { now: NOW });
    expect(h.db.creatorProfile.rows[0]).toMatchObject({ status: 'LEFT', leftAt: NOW, featured: false, trusted: false });
    expect(h.db.subscription.rows[0].status).toBe('CANCELLED');
    expect(h.db.user.rows[0].deletedAt).toEqual(NOW);
    expect(h.db.auditLog.rows[0]).toMatchObject({ action: 'CREATOR_ACCOUNT_DELETED' });
  });
});

describe('GET /admin/creators/left', () => {
  const asAdmin = async (role: 'ADMIN' | 'SUPPORT') => {
    await h.db.user.create({ data: { id: 'adm', email: 'adm@x.test', role: 'ADMIN', deletedAt: null } });
    await h.db.adminUser.create({ data: { id: 'a1', email: 'adm@x.test', role, totpEnabledAt: new Date(1000) } });
    return token('adm', 'ADMIN');
  };
  const list = (t: string) => request(app).get(`${api}/admin/creators/left?limit=10`).set('Authorization', t);

  it('lists left and deleted creators, newest first, paginated', async () => {
    await h.db.user.create({ data: { id: 'u2', handle: 'deleted_x', deletedAt: NOW } });
    await h.db.creatorProfile.create({ data: { id: 'c2', userId: 'u2', displayName: 'Deleted creator', status: 'LEFT', leftAt: NOW } });
    h.db.creatorProfile.findMany = vi.fn(async () => [
      { userId: 'u2', displayName: 'Deleted creator', leftAt: NOW, user: { handle: 'deleted_x', deletedAt: NOW } },
      { userId: 'u3', displayName: 'Lee', leftAt: new Date('2026-12-01T00:00:00Z'), user: { handle: 'lee', deletedAt: null } },
    ]);
    const res = await list(await asAdmin('ADMIN'));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { userId: 'u2', handle: 'deleted_x', displayName: 'Deleted creator', leftAt: NOW.toISOString(), reason: 'ACCOUNT_DELETED' },
      { userId: 'u3', handle: 'lee', displayName: 'Lee', leftAt: '2026-12-01T00:00:00.000Z', reason: 'LEFT' },
    ]);
    expect(res.body.meta).toMatchObject({ page: 1, limit: 10, total: 1 });
    const q = (h.db.creatorProfile.findMany as any).mock.calls[0][0];
    expect(q).toMatchObject({ where: { status: 'LEFT' }, skip: 0, take: 10, orderBy: [{ leftAt: 'desc' }, { id: 'asc' }] });
  });

  it('SUPPORT gets 403; a creator gets 403; no token gets 401', async () => {
    expect((await list(await asAdmin('SUPPORT'))).status).toBe(403);
    expect((await list(token('u1', 'BOTH'))).status).toBe(403);
    expect((await request(app).get(`${api}/admin/creators/left`)).status).toBe(401);
  });
});
