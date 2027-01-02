import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

const h = vi.hoisted(() => {
  const model = (...fns: string[]) => Object.fromEntries(fns.map((f) => [f, vi.fn()]));
  const db: Record<string, any> = {
    user: model('findUnique', 'update', 'updateMany', 'findMany'),
    adminUser: model('findUnique'),
    auditLog: model('create', 'findMany', 'count'),
    city: model('findMany'),
    creatorAccessCode: model('findUnique', 'findMany', 'count', 'create', 'createManyAndReturn', 'update'),
    creatorAccessRedemption: model('findUnique', 'create', 'groupBy'),
    subscription: model('findFirst', 'findMany', 'create', 'updateMany'),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  return { db, users: {} as Record<string, any>, adminRole: 'ADMIN' };
});
vi.mock('../src/lib/prisma', () => ({ prisma: h.db }));
vi.mock('../src/lib/businessRules', () => ({
  getBusinessRule: vi.fn(async (key: string) => (key === 'AGENCY_PLUS_DAYS' ? 365 : 1)),
  clearBusinessRuleCache: vi.fn(),
}));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn(async () => false) }));
vi.mock('../src/lib/tell', () => ({ tell: vi.fn() }));
vi.mock('../src/lib/email', () => ({ sendEmail: vi.fn(async () => true) }));

import app from '../src/app';
import { sendEmail } from '../src/lib/email';
import { cityKey } from '../src/modules/Admin/admin.gaps';

const db = h.db;
const DAY = 86_400_000;
const tokenFor = (id: string, role: string) => `Bearer ${jwt.sign({ id, email: `${id}@x.test`, role, mfa: 1000 }, 'test-secret')}`;
const call = (auth: string) => ({
  get: (p: string) => request(app).get(`/api/v1${p}`).set('Authorization', auth),
  post: (p: string, b: object = {}) => request(app).post(`/api/v1${p}`).set('Authorization', auth).send(b),
});
const admin = () => call(tokenFor('staff', 'ADMIN'));
const user = (id: string, extra: object = {}) => {
  h.users[id] = { id, email: `${id}@x.test`, role: 'CLIENT', deletedAt: null, creatorAccessAt: null, creatorAccessRedemption: null, ...extra };
  return call(tokenFor(id, 'CLIENT'));
};
const personal = (extra: object = {}) => ({
  id: 'k1', code: 'MKR-ABCDEF', kind: 'PERSONAL', agencyName: null, personName: 'Ana', city: 'Austin', email: 'ana@x.test', sentAt: null,
  grantsPlus: false, active: true, expiresAt: null, maxUses: 1, usedCount: 0, ...extra,
});
const audits = () => db.auditLog.create.mock.calls.map((c: any) => c[0].data);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(sendEmail).mockResolvedValue(true);
  h.users = { staff: { id: 'staff', email: 'staff@x.test', role: 'ADMIN', deletedAt: null } };
  h.adminRole = 'ADMIN';
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.$executeRaw.mockResolvedValue(1);
  db.user.findUnique.mockImplementation(async ({ where }: any) => h.users[where.id] ?? null);
  db.user.update.mockImplementation(async ({ where, data }: any) => Object.assign(h.users[where.id], data));
  db.adminUser.findUnique.mockImplementation(async () => ({ id: 'a1', email: 'staff@x.test', role: h.adminRole, active: true, totpEnabledAt: new Date(1000) }));
  db.creatorAccessCode.create.mockImplementation(async ({ data }: any) => ({ id: 'new', ...data }));
  db.creatorAccessCode.createManyAndReturn.mockImplementation(async ({ data }: any) => data.map((d: any, i: number) => ({ id: `b${i}`, ...d })).reverse());
  db.creatorAccessCode.update.mockImplementation(async ({ data }: any) => ({ ...personal(), ...data }));
  db.subscription.findFirst.mockResolvedValue(null);
  db.subscription.findMany.mockResolvedValue([]);
  db.subscription.create.mockImplementation(async ({ data }: any) => data);
});

describe('SUPPORT cannot use the new writes', () => {
  it.each(['/admin/creator-codes/bulk', '/admin/creator-codes/k1/send', '/admin/users/u1/revoke-plus'])('%s', async (path) => {
    h.adminRole = 'SUPPORT';
    await admin().post(path, {}).expect(403);
    await user('plain').post(path, {}).expect(403);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe('POST /admin/creator-codes', () => {
  it('grantsPlus defaults to true for AGENCY and false for PERSONAL, and can be set', async () => {
    const made = async (b: object) => (await admin().post('/admin/creator-codes', b).expect(201)).body.data;
    expect(await made({ city: 'Austin' })).toMatchObject({ kind: 'AGENCY', grantsPlus: true, city: 'Austin' });
    expect(await made({ kind: 'AGENCY', grantsPlus: false })).toMatchObject({ grantsPlus: false });
    expect(await made({ kind: 'PERSONAL' })).toMatchObject({ grantsPlus: false, maxUses: 1 });
    expect(await made({ kind: 'PERSONAL', grantsPlus: true })).toMatchObject({ grantsPlus: true });
  });

  it('saves the person, but not in the audit log', async () => {
    const r = await admin().post('/admin/creator-codes', { kind: 'PERSONAL', personName: 'Ana Lee', city: 'Austin', email: 'Ana@X.test' }).expect(201);
    expect(r.body.data).toMatchObject({ personName: 'Ana Lee', city: 'Austin', email: 'ana@x.test' });
    expect(audits()[0].action).toBe('CREATOR_CODE_CREATE');
    expect(JSON.stringify(audits())).not.toMatch(/ana/i);
  });

  it('personName and email are refused on an AGENCY code', async () => {
    await admin().post('/admin/creator-codes', { email: 'a@x.test' }).expect(400);
    await admin().post('/admin/creator-codes', { kind: 'AGENCY', personName: 'Ana' }).expect(400);
  });
});

describe('POST /admin/creator-codes/bulk', () => {
  it('makes one unique one-time code per person in the order sent, audited without names', async () => {
    const people = Array.from({ length: 100 }, (_, i) => ({ personName: `Person ${i}`, email: `p${i}@x.test` }));
    const rows = (await admin().post('/admin/creator-codes/bulk', { people }).expect(201)).body.data;
    expect(rows.map((r: any) => r.personName)).toEqual(people.map((p) => p.personName));
    expect(new Set(rows.map((r: any) => r.code)).size).toBe(100);
    expect(rows.every((r: any) => /^MKR-[A-HJ-NP-Z2-9]{6}$/.test(r.code) && r.kind === 'PERSONAL' && r.maxUses === 1 && r.grantsPlus === false)).toBe(true);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ action: 'CREATOR_CODE_BULK_CREATE', meta: { count: 100 } });
    expect(JSON.stringify(audits())).not.toMatch(/Person|@x\.test/);
  });

  it('refuses 0, 101 and one bad email, and saves nothing', async () => {
    for (const people of [[], Array.from({ length: 101 }, () => ({})), [{ email: 'ok@x.test' }, { email: 'bad' }]]) {
      await admin().post('/admin/creator-codes/bulk', { people }).expect(400);
    }
    expect(db.creatorAccessCode.createManyAndReturn).not.toHaveBeenCalled();
  });

  it('tries again with new codes after a clash', async () => {
    db.creatorAccessCode.createManyAndReturn.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    await admin().post('/admin/creator-codes/bulk', { people: [{}], grantsPlus: true }).expect(201);
    const [a, b] = db.creatorAccessCode.createManyAndReturn.mock.calls.map((c: any) => c[0].data[0]);
    expect(a.code).not.toBe(b.code);
    expect(b.grantsPlus).toBe(true);
    expect(audits()).toHaveLength(1);
  });
});

describe('POST /admin/creator-codes/:id/send', () => {
  const send = (b: object = {}) => admin().post('/admin/creator-codes/k1/send', b);

  it('emails the code, then saves sentAt; audited without the email', async () => {
    db.creatorAccessCode.findUnique.mockResolvedValue(personal());
    const r = await send().expect(200);
    expect(r.body.data.sentAt).toBeTruthy();
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'ana@x.test', text: expect.stringContaining('MKR-ABCDEF') }));
    expect(audits()[0].action).toBe('CREATOR_CODE_SEND');
    expect(JSON.stringify(audits())).not.toContain('ana@x.test');
  });

  it('another email can be given; without any email it is 400', async () => {
    db.creatorAccessCode.findUnique.mockResolvedValue(personal({ email: null }));
    await send().expect(400);
    expect((await send({ email: 'New@x.test' }).expect(200)).body.data.email).toBe('new@x.test');
  });

  it.each([
    ['agency', { kind: 'AGENCY' }], ['used', { usedCount: 1 }], ['switched off', { active: false }], ['expired', { expiresAt: new Date(Date.now() - 1000) }],
  ])('409 for a code that is %s', async (_n, extra) => {
    db.creatorAccessCode.findUnique.mockResolvedValue(personal(extra));
    expect((await send().expect(409)).body.code).toBe('CODE_NOT_SENDABLE');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sentAt is not set when the email was refused or never sent', async () => {
    db.creatorAccessCode.findUnique.mockResolvedValue(personal());
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error('Email send failed'));
    expect((await send().expect(502)).body.code).toBe('EMAIL_FAILED');
    vi.mocked(sendEmail).mockResolvedValueOnce(false);
    await send().expect(502);
    expect(db.creatorAccessCode.update).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it('404 for an unknown code', async () => {
    db.creatorAccessCode.findUnique.mockResolvedValue(null);
    await send().expect(404);
  });
});

describe('GET /admin/creator-codes filters', () => {
  it('kind, state and q; nothing is logged', async () => {
    db.creatorAccessCode.findMany.mockResolvedValue([]);
    db.creatorAccessCode.count.mockResolvedValue(0);
    await admin().get('/admin/creator-codes?kind=personal&state=unused&q=ana').expect(200);
    const where = db.creatorAccessCode.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ kind: 'PERSONAL', usedCount: 0 });
    expect(where.OR).toContainEqual({ email: { contains: 'ana', mode: 'insensitive' } });
    expect(db.creatorAccessCode.count).toHaveBeenCalledWith({ where });
    expect(audits()).toEqual([]);
    await admin().get('/admin/creator-codes?state=used').expect(200);
    expect(db.creatorAccessCode.findMany.mock.calls[1][0].where).toEqual({ usedCount: { gt: 0 } });
    await admin().get('/admin/creator-codes?state=maybe').expect(400);
    await admin().get('/admin/creator-codes?kind=x').expect(400);
  });
});

describe('redeem: grantsPlus decides the free Plus', () => {
  const redeem = (id: string) => user(id).post('/creator-access/redeem', { code: 'MKR-ABCDEF' }).expect(200);

  it('PERSONAL with grantsPlus gives Plus and answers its end', async () => {
    db.creatorAccessCode.findUnique.mockResolvedValue(personal({ grantsPlus: true }));
    const r = await redeem('g1');
    const { periodEnd } = db.subscription.create.mock.calls[0][0].data;
    expect(r.body.data).toMatchObject({ kind: 'PERSONAL', plusUntil: periodEnd.toISOString() });
  });

  it('AGENCY without grantsPlus gives none', async () => {
    db.creatorAccessCode.findUnique.mockResolvedValue(personal({ kind: 'AGENCY' }));
    expect((await redeem('g2')).body.data.plusUntil).toBeNull();
    expect(db.subscription.create).not.toHaveBeenCalled();
  });

  it('a code without Plus still shows free Plus the user already has', async () => {
    const periodEnd = new Date(Date.now() + 9 * DAY);
    db.creatorAccessCode.findUnique.mockResolvedValue(personal());
    db.subscription.findFirst.mockResolvedValue({ periodEnd });
    expect((await redeem('g3')).body.data.plusUntil).toBe(periodEnd.toISOString());
    expect(db.subscription.create).not.toHaveBeenCalled();
  });

  it('the same code again answers the COMP row and grants nothing new', async () => {
    const periodEnd = new Date(Date.now() + 9 * DAY);
    db.creatorAccessRedemption.findUnique.mockResolvedValue({ code: personal({ grantsPlus: true }) });
    db.subscription.findFirst.mockResolvedValue({ periodEnd });
    const r = await user('g4', { creatorAccessAt: new Date(), creatorAccessRedemption: { code: { code: 'MKR-ABCDEF' } } })
      .post('/creator-access/redeem', { code: 'MKR-ABCDEF' }).expect(200);
    expect(r.body.data.plusUntil).toBe(periodEnd.toISOString());
    expect(db.subscription.create).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('revoke-plus and user detail', () => {
  it('ends COMP rows only, audited', async () => {
    user('u1');
    const paidEnd = new Date(Date.now() + 5 * DAY);
    db.subscription.updateMany.mockResolvedValue({ count: 1 });
    db.subscription.findMany.mockResolvedValue([{ store: 'APP_STORE', periodEnd: paidEnd }]);
    const r = await admin().post('/admin/users/u1/revoke-plus').expect(200);
    expect(r.body.data).toEqual({ userId: 'u1', plusUntil: paidEnd.toISOString(), compPlus: false });
    expect(db.subscription.updateMany).toHaveBeenCalledTimes(1);
    const { where, data } = db.subscription.updateMany.mock.calls[0][0];
    expect(where).toMatchObject({ userId: 'u1', store: 'COMP' });
    expect(data).toEqual({ status: 'EXPIRED', periodEnd: expect.any(Date) });
    expect(audits()[0]).toMatchObject({ action: 'PLUS_REVOKE', target: 'user:u1' });
  });

  it('409 when there is no free Plus, 404 for an unknown user', async () => {
    user('u1');
    db.subscription.updateMany.mockResolvedValue({ count: 0 });
    expect((await admin().post('/admin/users/u1/revoke-plus').expect(409)).body.code).toBe('NO_COMP_PLUS');
    expect(db.auditLog.create).not.toHaveBeenCalled();
    await admin().post('/admin/users/nobody/revoke-plus').expect(404);
  });

  it('user detail shows plusUntil (latest end), compPlus and signupSource', async () => {
    user('u2', { subscriptions: [{ status: 'ACTIVE' }], signupSource: 'CREATOR_CODE' });
    const late = new Date(Date.now() + 50 * DAY);
    db.subscription.findMany.mockResolvedValue([{ store: 'COMP', periodEnd: new Date(Date.now() + DAY) }, { store: 'APP_STORE', periodEnd: late }]);
    const r = await admin().get('/admin/users/u2').expect(200);
    expect(r.body.data).toMatchObject({ plusActive: true, plusUntil: late.toISOString(), compPlus: true, signupSource: 'CREATOR_CODE' });
    expect(db.user.findUnique.mock.calls.at(-1)[0].select.signupSource).toBe(true);
  });
});

describe('cities and audit log', () => {
  it('cities get creators and clients, matched without case or the part after the comma', async () => {
    expect(cityKey(' Austin, TX, USA ')).toBe('austin');
    db.city.findMany.mockResolvedValue([{ id: 'c1', name: 'Austin, TX' }, { id: 'c2', name: 'Boston' }]);
    db.$queryRaw.mockResolvedValue([{ city: 'austin', creators: 3, clients: 8 }]);
    (db as any).creatorProfile = { findMany: async () => [] };
    const none = { approvedCreators: 0, creatorsInReview: 0, creatorsToAsk: 0 };
    const r = await admin().get('/admin/cities').expect(200);
    expect(r.body.data).toEqual([
      { id: 'c1', name: 'Austin, TX', creators: 3, clients: 8, waiting: 0, ...none }, { id: 'c2', name: 'Boston', creators: 0, clients: 0, waiting: 0, ...none },
    ]);
  });

  it('audit rows have adminEmail, null when the user did it', async () => {
    db.auditLog.findMany.mockResolvedValue([
      { id: 'l1', adminId: 'a1', action: 'X', target: 'x', admin: { email: 'staff@x.test' } }, { id: 'l2', adminId: null, action: 'Y', target: 'y', admin: null },
    ]);
    db.auditLog.count.mockResolvedValue(2);
    db.user.findMany.mockResolvedValue([]);
    const r = await admin().get('/admin/audit-log').expect(200);
    expect(r.body.data).toEqual([
      { id: 'l1', adminId: 'a1', action: 'X', target: 'x', adminEmail: 'staff@x.test', actorName: null, targetName: null },
      { id: 'l2', adminId: null, action: 'Y', target: 'y', adminEmail: null, actorName: null, targetName: null },
    ]);
  });
});
