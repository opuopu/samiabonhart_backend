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
    auditLog: model('create', 'count'),
    creatorAccessCode: model('findUnique', 'findMany', 'count', 'create', 'update'),
    creatorAccessRedemption: model('findUnique', 'findMany', 'count', 'create', 'groupBy'),
    creatorAccessRequest: model('findFirst', 'findUnique', 'findUniqueOrThrow', 'findMany', 'count', 'create', 'update', 'updateMany'),
    subscription: model('findFirst', 'findMany', 'create', 'update', 'updateMany'),
    creatorProfile: model('findUnique', 'update', 'updateMany'),
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  return { db, users: {} as Record<string, any>, adminRole: 'ADMIN' };
});
const RULES: Record<string, unknown> = { CREATOR_CODE_REQUIRED: true, AGENCY_PLUS_DAYS: 365, CREATOR_REAPPLY_DAYS: 30, COMP_PLUS_REMINDER_DAYS: 30 };
vi.mock('../src/lib/prisma', () => ({ prisma: h.db }));
vi.mock('../src/lib/businessRules', () => ({
  getBusinessRule: vi.fn(async (key: string) => (key in RULES ? RULES[key] : 1)),
  clearBusinessRuleCache: vi.fn(),
}));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn(async () => false) }));
vi.mock('../src/lib/tell', () => ({ tell: vi.fn() }));
vi.mock('../src/lib/email', () => ({ sendEmail: vi.fn(async () => undefined) }));
vi.mock('../src/modules/Trusted/trusted.service', async (orig) => ({ ...(await orig<object>()), refreshTrusted: vi.fn(async () => false) }));
vi.mock('../src/modules/Discovery/discovery.emptyState', async (orig) => ({ ...(await orig<object>()), notifyCreatorJoined: vi.fn(async () => 0) }));
// Readiness has its own tests (creator-readiness.test.ts); here every creator counts as ready.
vi.mock('../src/modules/CreatorSetup/creatorSetup.readiness', async (orig) => ({ ...(await orig<object>()), assertCreatorReady: vi.fn(async () => ({ ready: true })) }));

import app from '../src/app';
import { runCompPlusReminders } from '../src/jobs/compPlusJobs';
import { sendEmail } from '../src/lib/email';
import { tell } from '../src/lib/tell';

const db = h.db;
const V1 = '/api/v1';
const DAY = 24 * 60 * 60 * 1000;
const tokenFor = (id: string, role = 'CLIENT') => `Bearer ${jwt.sign({ id, email: `${id}@x.test`, role, mfa: 1000 }, 'test-secret')}`;
const userRow = (id: string, extra: Record<string, unknown> = {}) => {
  h.users[id] = { id, email: `${id}@x.test`, role: 'CLIENT', deletedAt: null, creatorAccessAt: null, creatorAccessRedemption: null, ...extra };
  return { auth: tokenFor(id, h.users[id].role) };
};
const as = (u: { auth: string }) => ({
  get: (p: string) => request(app).get(V1 + p).set('Authorization', u.auth),
  post: (p: string, b: object = {}) => request(app).post(V1 + p).set('Authorization', u.auth).send(b),
});
const guest = { post: (p: string, b: object = {}) => request(app).post(V1 + p).send(b) };
const staff = () => {
  h.users['u-staff'] = { id: 'u-staff', email: 'staff@x.test', role: 'ADMIN', deletedAt: null };
  return { auth: tokenFor('u-staff', 'ADMIN') };
};
const agency = (extra: Record<string, unknown> = {}) => ({
  id: 'ka', code: 'MK-AGENCY', kind: 'AGENCY', agencyName: 'Bright Agency', active: true, expiresAt: null, maxUses: 50, usedCount: 3, grantsPlus: true, ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.users = {};
  h.adminRole = 'ADMIN';
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.user.findUnique.mockImplementation(async ({ where }: any) => h.users[where.id] ?? null);
  db.user.update.mockImplementation(async ({ where, data }: any) => Object.assign(h.users[where.id], data));
  db.adminUser.findUnique.mockImplementation(async ({ where }: any) => (where.email === 'staff@x.test' ? { id: 'a1', email: where.email, role: h.adminRole, totpEnabledAt: new Date(1000) } : null));
  db.auditLog.create.mockResolvedValue({});
  db.$executeRaw.mockResolvedValue(1);
  db.creatorAccessCode.findUnique.mockResolvedValue(null);
  db.creatorAccessRequest.findFirst.mockResolvedValue(null);
  db.subscription.findFirst.mockResolvedValue(null);
  db.subscription.create.mockImplementation(async ({ data }: any) => ({ id: 'sub1', ...data }));
  db.subscription.update.mockImplementation(async ({ data }: any) => ({ id: 'sub0', ...data }));
});

describe('POST /creator-access/check (public)', () => {
  it('answers valid, kind and agencyName without a login and without using the code', async () => {
    db.creatorAccessCode.findUnique.mockResolvedValue(agency());
    const r = await guest.post('/creator-access/check', { code: ' mk-agency ' }).expect(200);
    expect(r.body.data).toEqual({ valid: true, kind: 'AGENCY', agencyName: 'Bright Agency' });
    expect(db.creatorAccessCode.findUnique).toHaveBeenCalledWith({ where: { code: 'MK-AGENCY' } });
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it('uses the same error codes as redeem', async () => {
    expect((await guest.post('/creator-access/check', { code: 'NOPE' }).expect(404)).body.code).toBe('INVALID_CODE');
    db.creatorAccessCode.findUnique.mockResolvedValue(agency({ expiresAt: new Date(Date.now() - 1000) }));
    expect((await guest.post('/creator-access/check', { code: 'MK-AGENCY' }).expect(410)).body.code).toBe('CODE_EXPIRED');
    db.creatorAccessCode.findUnique.mockResolvedValue(agency({ kind: 'PERSONAL', maxUses: 1, usedCount: 1 }));
    expect((await guest.post('/creator-access/check', { code: 'MKR-ABCDEF' }).expect(409)).body.code).toBe('CODE_USED_UP');
  });

  it('is rate-limited per IP', async () => {
    let last = 0;
    for (let i = 0; i < 25; i++) last = (await guest.post('/creator-access/check', { code: `BAD${i}` })).status;
    expect(last).toBe(429);
  });
});

describe('POST /creator-access/redeem gives agency Plus', () => {
  it('AGENCY code: creates one COMP subscription (ACTIVE, ANNUAL, +365 days) in the same transaction', async () => {
    const u = userRow('ra');
    db.creatorAccessCode.findUnique.mockResolvedValue(agency());
    const r = await as(u).post('/creator-access/redeem', { code: 'mk-agency' }).expect(200);
    expect(r.body.data).toMatchObject({ granted: true, kind: 'AGENCY', agencyName: 'Bright Agency' });
    const data = db.subscription.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ userId: 'ra', store: 'COMP', status: 'ACTIVE', period: 'ANNUAL', product: 'comp' });
    expect(data.grantedById).toBeUndefined();
    expect(Math.abs(data.periodEnd.getTime() - (Date.now() + 365 * DAY))).toBeLessThan(60_000);
    expect(new Date(r.body.data.plusUntil).getTime()).toBe(data.periodEnd.getTime());
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it('only once per user: an existing agency COMP row is kept', async () => {
    const u = userRow('ra2');
    db.creatorAccessCode.findUnique.mockResolvedValue(agency());
    db.subscription.findFirst.mockResolvedValue({ id: 'old', periodEnd: new Date(Date.now() + 100 * DAY) });
    const r = await as(u).post('/creator-access/redeem', { code: 'MK-AGENCY' }).expect(200);
    expect(db.subscription.create).not.toHaveBeenCalled();
    expect(r.body.data.plusUntil).toBeTruthy();
  });

  it('PERSONAL code gives no free Plus', async () => {
    const u = userRow('rp');
    db.creatorAccessCode.findUnique.mockResolvedValue(agency({ kind: 'PERSONAL', agencyName: null, maxUses: 1, usedCount: 0, grantsPlus: false }));
    const r = await as(u).post('/creator-access/redeem', { code: 'MKR-ABCDEF' }).expect(200);
    expect(r.body.data).toEqual({ granted: true, kind: 'PERSONAL', agencyName: null, plusUntil: null });
    expect(db.subscription.create).not.toHaveBeenCalled();
  });

  it('status shows kind, agency, free Plus end and the review', async () => {
    const u = userRow('st', { creatorAccessAt: new Date() });
    const end = new Date(Date.now() + 200 * DAY);
    const declinedAt = new Date(Date.now() - 5 * DAY);
    db.creatorAccessRedemption.findUnique.mockResolvedValue({ code: { kind: 'AGENCY', agencyName: 'Bright Agency' } });
    db.subscription.findFirst.mockResolvedValue({ status: 'ACTIVE', periodEnd: end });
    db.creatorProfile.findUnique.mockResolvedValue({ status: 'REJECTED', declineReason: 'Add more work', declinedAt });
    const r = await as(u).get('/creator-access/status').expect(200);
    expect(r.body.data).toMatchObject({
      granted: true, kind: 'AGENCY', agencyName: 'Bright Agency', plusUntil: end.toISOString(),
      review: { status: 'REJECTED', declineReason: 'Add more work', canReapplyAt: new Date(declinedAt.getTime() + 30 * DAY).toISOString() },
    });
  });
});

describe('POST /creator-access/requests (login optional)', () => {
  const body = { name: 'Ana Lee', email: 'Ana@Example.COM', city: 'Washington', whatYouCreate: 'Food reels', workUrl: 'https://instagram.com/ana' };

  it('a guest can ask; fields are mapped and the email lowercased', async () => {
    const r = await guest.post('/creator-access/requests', body).expect(201);
    expect(r.body.data).toEqual({ status: 'PENDING' });
    expect(db.creatorAccessRequest.create).toHaveBeenCalledWith({
      data: { userId: null, email: 'ana@example.com', name: 'Ana Lee', city: 'Washington', note: 'Food reels', socialUrl: 'https://instagram.com/ana' },
    });
  });

  it('a second PENDING request from the same email: same 201, nothing created', async () => {
    db.creatorAccessRequest.findFirst.mockResolvedValue({ id: 'r1' });
    const r = await guest.post('/creator-access/requests', { ...body, email: 'ANA@example.com' }).expect(201);
    expect(r.body.data).toEqual({ status: 'PENDING' });
    expect(db.creatorAccessRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'PENDING', OR: [{ email: 'ana@example.com' }] } }));
    expect(db.creatorAccessRequest.create).not.toHaveBeenCalled();
  });

  it('a guest needs an email; contact details in the name are blocked', async () => {
    const { email: _e, ...noEmail } = body;
    void _e;
    await guest.post('/creator-access/requests', noEmail).expect(400);
    await guest.post('/creator-access/requests', { ...body, name: 'text me on 202-555-0143' }).expect(400);
    expect(db.creatorAccessRequest.create).not.toHaveBeenCalled();
  });

  it('a logged-in user without an email field uses the account email', async () => {
    const u = userRow('qa');
    const { email: _e, ...noEmail } = body;
    void _e;
    await as(u).post('/creator-access/requests', noEmail).expect(201);
    expect(db.creatorAccessRequest.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'qa', email: 'qa@x.test' }) });
  });
});

describe('admin approve request makes a personal code', () => {
  it('creates MKR-XXXXXX (maxUses 1, PERSONAL), links it and emails it', async () => {
    db.creatorAccessRequest.updateMany.mockResolvedValue({ count: 1 });
    db.creatorAccessRequest.findUniqueOrThrow.mockResolvedValue({ id: 'r1', status: 'APPROVED', name: 'Ana', city: 'Washington', email: 'ana@example.com' });
    db.creatorAccessCode.create.mockImplementation(async ({ data }: any) => ({ id: 'kp', ...data }));
    db.creatorAccessRequest.update.mockImplementation(async ({ data }: any) => ({ id: 'r1', email: 'ana@example.com', name: 'Ana', status: 'APPROVED', ...data }));
    const r = await as(staff()).post('/admin/creator-access-requests/r1/approve').expect(200);
    expect(r.body.data.code).toMatch(/^MKR-[A-HJ-NP-Z2-9]{6}$/);
    expect(db.creatorAccessCode.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      kind: 'PERSONAL', maxUses: 1, createdById: 'a1', personName: 'Ana', city: 'Washington', email: 'ana@example.com', grantsPlus: false,
      note: 'Invitation request from Ana',
    }) });
    expect(db.creatorAccessRequest.update).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { codeId: 'kp' } });
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'ana@example.com', subject: "You're invited to Makora" }));
  });

  it.each([[true, 1], [false, 0]])('email accepted = %s: sentAt saved %i times', async (accepted, times) => {
    vi.mocked(sendEmail).mockResolvedValueOnce(accepted);
    db.creatorAccessCode.update.mockClear();
    db.creatorAccessRequest.updateMany.mockResolvedValue({ count: 1 });
    db.creatorAccessRequest.findUniqueOrThrow.mockResolvedValue({ id: 'r1', status: 'APPROVED', name: 'Ana', city: 'Washington', email: 'ana@example.com' });
    db.creatorAccessCode.create.mockImplementation(async ({ data }: any) => ({ id: 'kp', ...data }));
    db.creatorAccessRequest.update.mockImplementation(async ({ data }: any) => ({ id: 'r1', email: 'ana@example.com', name: 'Ana', status: 'APPROVED', ...data }));
    await as(staff()).post('/admin/creator-access-requests/r1/approve').expect(200);
    await new Promise((done) => setImmediate(done));
    expect(db.creatorAccessCode.update).toHaveBeenCalledTimes(times);
    if (accepted) expect(db.creatorAccessCode.update).toHaveBeenCalledWith({ where: { id: 'kp' }, data: { sentAt: expect.any(Date) } });
  });

  it('codes list has stats { sent, approved }; create takes kind AGENCY + agencyName', async () => {
    db.creatorAccessCode.findMany.mockResolvedValue([{ ...agency(), _count: { redemptions: 7 } }]);
    db.creatorAccessCode.count.mockResolvedValue(1);
    db.creatorAccessRedemption.groupBy.mockResolvedValue([{ codeId: 'ka', _count: { _all: 4 } }]);
    const list = await as(staff()).get('/admin/creator-codes').expect(200);
    expect(list.body.data[0]).toMatchObject({ kind: 'AGENCY', agencyName: 'Bright Agency', stats: { sent: 7, approved: 4 } });
    db.creatorAccessCode.create.mockImplementation(async ({ data }: any) => ({ id: 'k9', ...data }));
    const c = await as(staff()).post('/admin/creator-codes', { code: 'bright-2027', kind: 'AGENCY', agencyName: 'Bright Agency', maxUses: 40 }).expect(201);
    expect(c.body.data).toMatchObject({ code: 'BRIGHT-2027', kind: 'AGENCY', agencyName: 'Bright Agency', maxUses: 40 });
  });
});

describe('creator review', () => {
  const profile = (extra: Record<string, unknown> = {}) => ({
    id: 'c1', userId: 'cu', status: 'PENDING', featured: false, declinedAt: null, declineReason: null,
    user: { creatorAccessRedemption: { code: { kind: 'AGENCY' } } }, ...extra,
  });

  it('approve of an agency creator sets Featured and sends "Approved. Welcome to Makora"', async () => {
    db.creatorProfile.findUnique.mockResolvedValue(profile());
    db.creatorProfile.updateMany.mockResolvedValue({ count: 1 });
    await as(staff()).post('/admin/verifications/c1/decision', { decision: 'APPROVE' }).expect(200);
    expect(db.creatorProfile.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'APPROVED', featured: true, featuredAt: expect.any(Date) });
    expect(tell).toHaveBeenCalledWith('cu', expect.any(String), expect.anything(), 'Approved. Welcome to Makora', expect.any(String));
  });

  it('decline stores the reason and time', async () => {
    db.creatorProfile.findUnique.mockResolvedValue(profile({ user: { creatorAccessRedemption: null } }));
    db.creatorProfile.updateMany.mockResolvedValue({ count: 1 });
    await as(staff()).post('/admin/verifications/c1/decision', { decision: 'REJECT', reason: 'Add more work' }).expect(200);
    expect(db.creatorProfile.updateMany.mock.calls[0][0].data).toEqual({ status: 'REJECTED', declineReason: 'Add more work', declinedAt: expect.any(Date) });
  });

  it('queue sorts agency creators first and marks them', async () => {
    db.creatorProfile.findMany = vi.fn(async () => [{ id: 'c1', user: { creatorAccessRedemption: { code: { kind: 'AGENCY', agencyName: 'Bright Agency' } } } }]);
    db.creatorProfile.count = vi.fn(async () => 1);
    const r = await as(staff()).get('/admin/verifications').expect(200);
    expect(r.body.data[0]).toMatchObject({ agency: true, agencyName: 'Bright Agency' });
    expect((db.creatorProfile.findMany as any).mock.calls[0][0].orderBy[0]).toEqual({ user: { creatorAccessRedemption: { code: { kind: 'asc' } } } });
  });

  it('resubmit before CREATOR_REAPPLY_DAYS answers 409 REAPPLY_TOO_SOON; after it moves to PENDING', async () => {
    const u = userRow('cu', { creatorAccessAt: new Date(), role: 'CREATOR' });
    db.creatorProfile.findUnique.mockResolvedValue(profile({ status: 'REJECTED', declinedAt: new Date(Date.now() - 5 * DAY) }));
    const r = await as(u).post('/creator/me/submit').expect(409);
    expect(r.body.code).toBe('REAPPLY_TOO_SOON');
    expect(db.creatorProfile.updateMany).not.toHaveBeenCalled();
    db.creatorProfile.findUnique.mockResolvedValue(profile({ status: 'REJECTED', declinedAt: new Date(Date.now() - 31 * DAY) }));
    db.creatorProfile.updateMany.mockResolvedValue({ count: 1 });
    expect((await as(u).post('/creator/me/submit').expect(200)).body.data.status).toBe('PENDING');
  });
});

describe('admin feature and grant-plus', () => {
  it('only ADMIN: users get 403, SUPPORT gets 403', async () => {
    await as(userRow('plain')).post('/admin/creators/c1/feature', { featured: true }).expect(403);
    await as(userRow('plain2')).post('/admin/users/u1/grant-plus', {}).expect(403);
    h.adminRole = 'SUPPORT';
    await as(staff()).post('/admin/creators/c1/feature', { featured: true }).expect(403);
    await as(staff()).post('/admin/users/u1/grant-plus', {}).expect(403);
    expect(db.creatorProfile.update).not.toHaveBeenCalled();
    expect(db.subscription.create).not.toHaveBeenCalled();
  });

  it('ADMIN sets Featured (audited)', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1' });
    db.creatorProfile.update.mockImplementation(async ({ data }: any) => ({ id: 'c1', ...data }));
    const r = await as(staff()).post('/admin/creators/c1/feature', { featured: true }).expect(200);
    expect(r.body.data).toMatchObject({ featured: true });
    expect(db.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'CREATOR_FEATURE', adminId: 'a1' }) });
    await as(staff()).post('/admin/creators/c1/feature', {}).expect(400);
  });

  it('ADMIN grants free Plus (default 365 days, grantedById, audited)', async () => {
    userRow('u1');
    const r = await as(staff()).post('/admin/users/u1/grant-plus', {}).expect(200);
    expect(r.body.data).toMatchObject({ userId: 'u1', store: 'COMP', status: 'ACTIVE', grantedById: 'a1' });
    expect(Math.abs(new Date(r.body.data.periodEnd).getTime() - (Date.now() + 365 * DAY))).toBeLessThan(60_000);
    expect(db.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'PLUS_GRANT' }) });
    await as(staff()).post('/admin/users/nobody/grant-plus', { days: 30 }).expect(404);
  });
});

describe('comp Plus reminder job', () => {
  it('reminds once and sets reminderAt', async () => {
    db.subscription.findMany.mockResolvedValue([{ id: 's1', userId: 'u1', createdAt: new Date(Date.now() - 355 * DAY), updatedAt: new Date(Date.now() - 355 * DAY), reminderAt: null, periodEnd: new Date(Date.now() + 10 * DAY) }]);
    db.subscription.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await runCompPlusReminders()).toBe(1);
    expect(db.subscription.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ store: 'COMP', reminderAt: null }) }));
    expect(tell).toHaveBeenCalledTimes(1);
    expect(await runCompPlusReminders()).toBe(0);
  });
});
