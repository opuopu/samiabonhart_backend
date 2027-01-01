import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

const h = vi.hoisted(() => {
  const model = (...fns: string[]) => Object.fromEntries(fns.map((f) => [f, vi.fn()]));
  const db: Record<string, any> = {
    user: model('findUnique', 'update', 'updateMany'),
    adminUser: model('findUnique'),
    auditLog: model('create'),
    creatorAccessCode: model('findUnique', 'findMany', 'count', 'create', 'update'),
    creatorAccessRedemption: model('findUnique', 'findMany', 'count', 'create', 'groupBy'),
    creatorAccessRequest: model('findFirst', 'findUnique', 'findUniqueOrThrow', 'findMany', 'count', 'create', 'update', 'updateMany'),
    subscription: model('findFirst', 'create'),
    creatorProfile: model('findUnique', 'count'),
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  return { db, users: {} as Record<string, any>, rule: { value: true as unknown }, adminRole: 'ADMIN' };
});
vi.mock('../src/lib/prisma', () => ({ prisma: h.db }));
vi.mock('../src/lib/businessRules', () => ({
  getBusinessRule: vi.fn(async (key: string) => (key === 'CREATOR_CODE_REQUIRED' ? h.rule.value : 1)),
  clearBusinessRuleCache: vi.fn(),
}));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn(async () => false) }));
vi.mock('../src/lib/tell', () => ({ tell: vi.fn() }));
vi.mock('../src/lib/email', () => ({ sendEmail: vi.fn(async () => undefined) }));

import app from '../src/app';
import { sendEmail } from '../src/lib/email';

const db = h.db;
const V1 = '/api/v1';
const tokenFor = (id: string, role = 'CLIENT') => `Bearer ${jwt.sign({ id, email: `${id}@x.test`, role, mfa: 1000 }, 'test-secret')}`;
const userRow = (id: string, extra: Record<string, unknown> = {}) => {
  h.users[id] = {
    id, email: `${id}@x.test`, role: 'CLIENT', deletedAt: null, handle: id, displayName: id, creatorAccessAt: null,
    creatorAccessRedemption: null, birthday: null, acceptedTermsAt: null, ...extra,
  };
  return { id, auth: tokenFor(id, h.users[id].role) };
};
const as = (u: { auth: string }) => ({ get: (p: string) => request(app).get(V1 + p).set('Authorization', u.auth),
  post: (p: string, b: object = {}) => request(app).post(V1 + p).set('Authorization', u.auth).send(b),
  patch: (p: string, b: object = {}) => request(app).patch(V1 + p).set('Authorization', u.auth).send(b) });

const code = (extra: Record<string, unknown> = {}) => ({ id: 'k1', code: 'MK-START', active: true, expiresAt: null, maxUses: 5, usedCount: 0, ...extra });
const pending = { id: 'r1', userId: 'req-user', status: 'PENDING', reason: null };

beforeEach(() => {
  vi.clearAllMocks();
  h.users = {};
  h.rule.value = true;
  h.adminRole = 'ADMIN';
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.user.findUnique.mockImplementation(async ({ where }: any) => h.users[where.id] ?? null);
  db.user.update.mockImplementation(async ({ where, data }: any) => Object.assign(h.users[where.id], data));
  db.user.updateMany.mockResolvedValue({ count: 1 });
  db.adminUser.findUnique.mockImplementation(async ({ where }: any) => (where.email === 'staff@x.test' ? { id: 'a1', email: where.email, role: h.adminRole, totpEnabledAt: new Date(1000) } : null));
  db.auditLog.create.mockResolvedValue({});
  db.$executeRaw.mockResolvedValue(1);
  db.creatorAccessCode.findUnique.mockResolvedValue(null);
  db.creatorAccessRequest.findFirst.mockResolvedValue(null);
  db.creatorAccessRedemption.count.mockResolvedValue(0);
  db.creatorProfile.count.mockResolvedValue(0);
});

describe('GET /creator-access/status', () => {
  it('shows required, granted and no request', async () => {
    const u = userRow('s1');
    const r = await as(u).get('/creator-access/status').expect(200);
    expect(r.body.data).toEqual({ required: true, granted: false, kind: null, agencyName: null, plusUntil: null, plus: null, request: null, review: null });
  });

  it('shows the latest request status and reason', async () => {
    const u = userRow('s2', { creatorAccessAt: new Date() });
    db.creatorAccessRequest.findFirst.mockResolvedValue({ status: 'DECLINED', reason: 'Not yet', name: 'x' });
    h.rule.value = false;
    const r = await as(u).get('/creator-access/status').expect(200);
    expect(r.body.data).toMatchObject({ required: false, granted: true, request: { status: 'DECLINED', reason: 'Not yet' } });
  });

  it('needs a login', async () => {
    await request(app).get(`${V1}/creator-access/status`).expect(401);
  });
});

describe('POST /creator-access/redeem', () => {
  it('grants access, counts one use atomically and normalises the code', async () => {
    const u = userRow('r-ok');
    db.creatorAccessCode.findUnique.mockResolvedValue(code());
    const r = await as(u).post('/creator-access/redeem', { code: '  mk-start ' }).expect(200);
    expect(r.body.data).toMatchObject({ granted: true });
    expect(db.creatorAccessCode.findUnique).toHaveBeenCalledWith({ where: { code: 'MK-START' } });
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(db.creatorAccessRedemption.create).toHaveBeenCalledWith({ data: { codeId: 'k1', userId: 'r-ok' } });
    expect(h.users['r-ok'].creatorAccessAt).toBeInstanceOf(Date);
  });

  it('is idempotent: the same user and code again counts nothing', async () => {
    const u = userRow('r-again', { creatorAccessAt: new Date(), creatorAccessRedemption: { code: { code: 'MK-START' } } });
    const r = await as(u).post('/creator-access/redeem', { code: 'mk-start' }).expect(200);
    expect(r.body.data).toMatchObject({ granted: true });
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(db.creatorAccessRedemption.create).not.toHaveBeenCalled();
  });

  it('409 ALREADY_GRANTED when access came another way', async () => {
    const u = userRow('r-has', { creatorAccessAt: new Date() });
    const r = await as(u).post('/creator-access/redeem', { code: 'MK-START' }).expect(409);
    expect(r.body.code).toBe('ALREADY_GRANTED');
  });

  it('404 INVALID_CODE for an unknown or inactive code', async () => {
    const u = userRow('r-bad');
    expect((await as(u).post('/creator-access/redeem', { code: 'NOPE' }).expect(404)).body.code).toBe('INVALID_CODE');
    db.creatorAccessCode.findUnique.mockResolvedValue(code({ active: false }));
    expect((await as(u).post('/creator-access/redeem', { code: 'MK-START' }).expect(404)).body.code).toBe('INVALID_CODE');
  });

  it('410 CODE_EXPIRED', async () => {
    const u = userRow('r-exp');
    db.creatorAccessCode.findUnique.mockResolvedValue(code({ expiresAt: new Date(Date.now() - 1000) }));
    expect((await as(u).post('/creator-access/redeem', { code: 'MK-START' }).expect(410)).body.code).toBe('CODE_EXPIRED');
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it('409 CODE_USED_UP when the atomic update finds no room', async () => {
    const u = userRow('r-full');
    db.creatorAccessCode.findUnique.mockResolvedValue(code({ maxUses: 1, usedCount: 1 }));
    db.$executeRaw.mockResolvedValue(0);
    expect((await as(u).post('/creator-access/redeem', { code: 'MK-START' }).expect(409)).body.code).toBe('CODE_USED_UP');
    expect(db.creatorAccessRedemption.create).not.toHaveBeenCalled();
  });

  it('a racing second redeem by the same user still answers granted', async () => {
    const u = userRow('r-race');
    db.creatorAccessCode.findUnique.mockResolvedValue(code());
    db.creatorAccessRedemption.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    db.creatorAccessRedemption.findUnique.mockResolvedValue({ userId: 'r-race', code: { code: 'MK-START' } });
    expect((await as(u).post('/creator-access/redeem', { code: 'MK-START' }).expect(200)).body.data).toMatchObject({ granted: true });
  });

  it('400 without a code', async () => {
    await as(userRow('r-val')).post('/creator-access/redeem', {}).expect(400);
  });

  it('is rate-limited per user', async () => {
    const u = userRow('r-limit');
    for (let i = 0; i < 10; i++) await as(u).post('/creator-access/redeem', { code: `BAD${i}` }).expect(404);
    await as(u).post('/creator-access/redeem', { code: 'BAD' }).expect(429);
    // Another user is not affected.
    await as(userRow('r-other')).post('/creator-access/redeem', { code: 'BAD' }).expect(404);
  });
});

describe('POST /creator-access/requests', () => {
  const body = { name: 'Ana Lee', city: 'Washington', socialUrl: 'https://instagram.com/ana', note: 'I shoot food.' };

  it('creates a PENDING request (201) under a per-user lock', async () => {
    const u = userRow('q-ok');
    db.creatorAccessRequest.create.mockImplementation(async ({ data }: any) => ({ id: 'r9', status: 'PENDING', reason: null, ...data }));
    const r = await as(u).post('/creator-access/requests', body).expect(201);
    expect(r.body.data).toEqual({ status: 'PENDING' });
    expect(db.creatorAccessRequest.create).toHaveBeenCalledWith({ data: expect.objectContaining({ name: 'Ana Lee', city: 'Washington', userId: 'q-ok', email: 'q-ok@x.test' }) });
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('only one PENDING request per user (same 201, nothing created)', async () => {
    const u = userRow('q-dup');
    db.creatorAccessRequest.findFirst.mockResolvedValue(pending);
    expect((await as(u).post('/creator-access/requests', body).expect(201)).body.data).toEqual({ status: 'PENDING' });
    expect(db.creatorAccessRequest.create).not.toHaveBeenCalled();
  });

  it('409 ALREADY_GRANTED when the user already has access', async () => {
    const u = userRow('q-has', { creatorAccessAt: new Date() });
    expect((await as(u).post('/creator-access/requests', body).expect(409)).body.code).toBe('ALREADY_GRANTED');
  });

  it('the note for staff may hold contact details, the name may not', async () => {
    const u = userRow('q-contact');
    await as(u).post('/creator-access/requests', { ...body, name: 'text me on 202-555-0143' }).expect(400);
    expect(db.creatorAccessRequest.create).not.toHaveBeenCalled();
    await as(u).post('/creator-access/requests', { ...body, note: 'text me on 202-555-0143' }).expect(201);
  });

  it('400 on missing city or a bad social link', async () => {
    const u = userRow('q-val');
    await as(u).post('/creator-access/requests', { name: 'Ana' }).expect(400);
    await as(u).post('/creator-access/requests', { ...body, socialUrl: 'not a link' }).expect(400);
  });
});

describe('enforcement: 403 CREATOR_ACCESS_REQUIRED without access', () => {
  const blocked: ['post' | 'patch', string, object][] = [
    ['patch', '/auth/me/role', { role: 'CREATOR' }],
    ['patch', '/auth/me/role', { role: 'BOTH' }],
    ['post', '/creator/me', {}],
    ['patch', '/creator/me', {}],
    ['patch', '/creator/me/online', { online: true }],
    ['post', '/offers', {}],
    ['patch', '/offers/o1', {}],
    ['post', '/payments/connect/onboarding', {}],
    ['post', '/verification/session', {}],
  ];

  it.each(blocked)('%s %s', async (m, p, b) => {
    const u = userRow('e-no', { role: 'BOTH' });
    const r = await as(u)[m](p, b).expect(403);
    expect(r.body.code).toBe('CREATOR_ACCESS_REQUIRED');
  });

  it('switching to CLIENT and going offline are not blocked', async () => {
    const u = userRow('e-client');
    const r = await as(u).patch('/auth/me/role', { role: 'CLIENT' }).expect(200);
    expect(r.body.data.role).toBe('CLIENT');
    const off = await as(userRow('e-off', { role: 'CREATOR' })).patch('/creator/me/online', { online: false });
    expect(off.body.code).not.toBe('CREATOR_ACCESS_REQUIRED');
    // Clients use the ID check too (meetups): not gated.
    const idCheck = await as(userRow('e-id-client')).post('/verification/session');
    expect(idCheck.body.code).not.toBe('CREATOR_ACCESS_REQUIRED');
  });

  it('a user with access can switch to CREATOR', async () => {
    const u = userRow('e-yes', { creatorAccessAt: new Date() });
    expect((await as(u).patch('/auth/me/role', { role: 'CREATOR' }).expect(200)).body.data.role).toBe('CREATOR');
  });

  it('nothing is blocked when CREATOR_CODE_REQUIRED is false', async () => {
    h.rule.value = false;
    const u = userRow('e-off-rule');
    await as(u).patch('/auth/me/role', { role: 'CREATOR' }).expect(200);
  });
});

describe('GET /me exposes creatorAccess', () => {
  it('on /me and /auth/me', async () => {
    const u = userRow('m1');
    expect((await as(u).get('/me').expect(200)).body.data.creatorAccess).toEqual({ required: true, granted: false });
    h.users.m1.creatorAccessAt = new Date();
    expect((await as(u).get('/auth/me').expect(200)).body.data.creatorAccess).toEqual({ required: true, granted: true });
  });
});

describe('admin creator codes and requests', () => {
  const staff = () => {
    h.users['u-staff'] = { id: 'u-staff', email: 'staff@x.test', role: 'ADMIN', deletedAt: null };
    return { auth: tokenFor('u-staff', 'ADMIN') };
  };

  it('non-admin users get 403', async () => {
    await as(userRow('plain')).get('/admin/creator-codes').expect(403);
  });

  it('SUPPORT can read everything; only looking at who used a code is audit-logged', async () => {
    h.adminRole = 'SUPPORT';
    db.creatorAccessCode.findMany.mockResolvedValue([{ ...code(), _count: { redemptions: 0 } }]);
    db.creatorAccessRedemption.groupBy.mockResolvedValue([]);
    db.creatorAccessCode.count.mockResolvedValue(1);
    db.creatorAccessCode.findUnique.mockResolvedValue(code());
    db.creatorAccessRedemption.findMany.mockResolvedValue([]);
    db.creatorAccessRedemption.count.mockResolvedValue(0);
    db.creatorAccessRequest.findMany.mockResolvedValue([pending]);
    db.creatorAccessRequest.count.mockResolvedValue(1);
    const s = as(staff());
    const codes = await s.get('/admin/creator-codes').expect(200);
    expect(codes.body.meta).toMatchObject({ total: 1 });
    await s.get('/admin/creator-codes/k1/redemptions').expect(200);
    await s.get('/admin/creator-access-requests?status=pending').expect(200);
    expect(db.creatorAccessRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'PENDING' } }));
    expect(db.auditLog.create.mock.calls.map((c: any) => c[0].data.action)).toEqual(['CREATOR_CODE_REDEMPTIONS_VIEW']);
  });

  it('SUPPORT cannot write', async () => {
    h.adminRole = 'SUPPORT';
    const s = as(staff());
    await s.post('/admin/creator-codes', { code: 'MK-NEW1' }).expect(403);
    await s.patch('/admin/creator-codes/k1', { active: false }).expect(403);
    await s.post('/admin/creator-access-requests/r1/approve').expect(403);
    await s.post('/admin/creator-access-requests/r1/decline', { reason: 'x' }).expect(403);
  });

  it('ADMIN creates a code (stored uppercase, audit-logged)', async () => {
    db.creatorAccessCode.create.mockImplementation(async ({ data }: any) => ({ id: 'k2', usedCount: 0, active: true, ...data }));
    const r = await as(staff()).post('/admin/creator-codes', { code: 'mk-spring', maxUses: 20, note: 'Spring batch' }).expect(201);
    expect(r.body.data).toMatchObject({ code: 'MK-SPRING', maxUses: 20, createdById: 'a1' });
    expect(db.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'CREATOR_CODE_CREATE', adminId: 'a1' }) });
  });

  it('ADMIN gets a generated code when none is given; 409 CODE_TAKEN on a clash; 400 on a bad code', async () => {
    db.creatorAccessCode.create.mockImplementation(async ({ data }: any) => ({ id: 'k3', ...data }));
    const r = await as(staff()).post('/admin/creator-codes', {}).expect(201);
    expect(r.body.data.code).toMatch(/^MK-[0-9A-F]{8}$/);
    db.creatorAccessCode.create.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    expect((await as(staff()).post('/admin/creator-codes', { code: 'MK-SPRING' }).expect(409)).body.code).toBe('CODE_TAKEN');
    await as(staff()).post('/admin/creator-codes', { code: 'a b' }).expect(400);
  });

  it('ADMIN updates a code; 404 when missing', async () => {
    db.creatorAccessCode.findUnique.mockResolvedValueOnce(code());
    db.creatorAccessCode.update.mockImplementation(async ({ data }: any) => ({ ...code(), ...data }));
    const r = await as(staff()).patch('/admin/creator-codes/k1', { active: false, maxUses: null, expiresAt: '2027-01-01T00:00:00.000Z' }).expect(200);
    expect(r.body.data).toMatchObject({ active: false, maxUses: null });
    expect(db.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'CREATOR_CODE_UPDATE' }) });
    await as(staff()).patch('/admin/creator-codes/zz', { active: true }).expect(404);
    await as(staff()).get('/admin/creator-codes/zz/redemptions').expect(404);
  });

  it('400 on an unknown status filter', async () => {
    await as(staff()).get('/admin/creator-access-requests?status=MAYBE').expect(400);
  });

  it('approve makes a PERSONAL code, logs and emails it', async () => {
    db.creatorAccessRequest.updateMany.mockResolvedValue({ count: 1 });
    db.creatorAccessRequest.findUniqueOrThrow.mockResolvedValue({ ...pending, status: 'APPROVED', reviewedById: 'a1' });
    db.creatorAccessCode.create.mockImplementation(async ({ data }: any) => ({ id: 'kp', ...data }));
    db.creatorAccessRequest.update.mockImplementation(async ({ data }: any) => ({ ...pending, email: 'ana@x.test', name: 'Ana', status: 'APPROVED', ...data }));
    const r = await as(staff()).post('/admin/creator-access-requests/r1/approve').expect(200);
    expect(r.body.data).toMatchObject({ status: 'APPROVED', codeId: 'kp' });
    expect(r.body.data.code).toMatch(/^MKR-[A-HJ-NP-Z2-9]{6}$/);
    expect(db.creatorAccessRequest.updateMany).toHaveBeenCalledWith({ where: { id: 'r1', status: 'PENDING' }, data: expect.objectContaining({ status: 'APPROVED', reviewedById: 'a1' }) });
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'CREATOR_REQUEST_APPROVE' }) });
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'ana@x.test', subject: "You're invited to Makora", text: expect.stringContaining(r.body.data.code) }));
  });

  it('approve: 409 when already reviewed, 404 when missing', async () => {
    db.creatorAccessRequest.updateMany.mockResolvedValue({ count: 0 });
    db.creatorAccessRequest.findUnique.mockResolvedValueOnce({ id: 'r1' });
    expect((await as(staff()).post('/admin/creator-access-requests/r1/approve').expect(409)).body.code).toBe('REQUEST_NOT_PENDING');
    db.creatorAccessRequest.findUnique.mockResolvedValueOnce(null);
    await as(staff()).post('/admin/creator-access-requests/zz/approve').expect(404);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('decline needs a reason, stores it and notifies', async () => {
    await as(staff()).post('/admin/creator-access-requests/r1/decline', {}).expect(400);
    db.creatorAccessRequest.updateMany.mockResolvedValue({ count: 1 });
    db.creatorAccessRequest.findUniqueOrThrow.mockResolvedValue({ ...pending, email: 'ana@x.test', name: 'Ana', status: 'DECLINED', reason: 'Portfolio too thin' });
    const r = await as(staff()).post('/admin/creator-access-requests/r1/decline', { reason: 'Portfolio too thin' }).expect(200);
    expect(r.body.data).toMatchObject({ status: 'DECLINED', reason: 'Portfolio too thin' });
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'ana@x.test', subject: 'Your Makora invitation request' }));
  });
});
