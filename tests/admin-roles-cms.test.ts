import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

const db = vi.hoisted(() => {
  const model = (...fns: string[]) => Object.fromEntries(fns.map((f) => [f, vi.fn()]));
  const root: Record<string, any> = {
    user: model('findUnique', 'findMany', 'create', 'update', 'count'),
    adminUser: model('findUnique', 'findMany', 'create', 'update'),
    auditLog: model('create', 'findMany', 'count'),
    idea: model('findMany', 'create', 'update', 'delete'),
    perk: model('findMany', 'create', 'update', 'delete'),
    legalPage: model('findMany', 'findUnique', 'create', 'update'),
    report: model('findUnique', 'update', 'findMany', 'count'),
    promoCode: model('create', 'findMany', 'count'),
    businessRule: model('upsert', 'findMany'),
    city: model('findMany', 'create'),
    booking: model('findMany', 'count'),
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
  };
  root.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(root));
  return root;
});
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/businessRules', () => ({ getBusinessRule: vi.fn(), clearBusinessRuleCache: vi.fn() }));

import app from '../src/app';
import { AdminService } from '../src/modules/Admin/admin.service';
import { ModerationAdminService } from '../src/modules/Moderation/moderation.service';

const token = jwt.sign({ email: 'staff@x.test', role: 'ADMIN', id: 'u-staff', mfa: 1000 }, 'test-secret');
const as = (role: 'OWNER' | 'ADMIN' | 'SUPPORT') => db.adminUser.findUnique.mockImplementation(async ({ where = {} }: any = {}) =>
  where.email === 'staff@x.test' ? { id: 'a1', email: 'staff@x.test', role, totpEnabledAt: new Date(1000) } : where.id === 'a2' ? { id: 'a2', email: 'b@x.test', role: 'SUPPORT' } : null);
const api = '/api/v1';
const get = (p: string) => request(app).get(api + p).set('Authorization', token);
const send = (m: 'post' | 'patch' | 'put' | 'delete', p: string, body: object = {}) => request(app)[m](api + p).set('Authorization', token).send(body);

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.user.findUnique.mockImplementation(async ({ where = {} }: any = {}) => ({ id: where.id, email: 'staff@x.test', role: 'ADMIN', deletedAt: null }));
  vi.spyOn(AdminService, 'listUsers').mockResolvedValue({ rows: [], total: 0 });
  vi.spyOn(AdminService, 'listBookings').mockResolvedValue({ rows: [], total: 0 });
  vi.spyOn(AdminService, 'listDisputes').mockResolvedValue({ rows: [], total: 0 });
  vi.spyOn(AdminService, 'listReports').mockResolvedValue({ rows: [], total: 0 });
  vi.spyOn(AdminService, 'updateReport').mockResolvedValue({} as never);
  vi.spyOn(AdminService, 'resolveDispute').mockResolvedValue({} as never);
  vi.spyOn(AdminService, 'listRules').mockResolvedValue([] as never);
  vi.spyOn(ModerationAdminService, 'list').mockResolvedValue({ rows: [], total: 0 } as never);
  vi.spyOn(ModerationAdminService, 'approve').mockResolvedValue({} as never);
  vi.spyOn(ModerationAdminService, 'remove').mockResolvedValue({} as never);
});

describe('SUPPORT role', () => {
  beforeEach(() => as('SUPPORT'));

  it('can view users, bookings, disputes and reports', async () => {
    for (const p of ['/admin/users', '/admin/bookings', '/admin/disputes', '/admin/reports']) {
      expect((await get(p)).status, p).toBe(200);
    }
  });

  it('can review or dismiss a report', async () => {
    expect((await send('patch', '/admin/reports/r1', { status: 'REVIEWING' })).status).toBe(200);
    expect((await send('patch', '/admin/reports/r1', { status: 'DISMISSED' })).status).toBe(200);
  });

  it('cannot action a report or add a strike through a report', async () => {
    expect((await send('patch', '/admin/reports/r1', { status: 'ACTIONED' })).status).toBe(403);
    expect((await send('patch', '/admin/reports/r1', { status: 'REVIEWING', strikeReason: 'x' })).status).toBe(403);
    expect(AdminService.updateReport).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 'ACTIONED', undefined);
  });

  it('cannot do money actions, strikes, rules, promos, cities, CMS or admin management', async () => {
    const blocked: [any, string, object?][] = [
      ['post', '/admin/disputes/b1/resolve', { resolution: 'REFUND' }],
      ['post', '/admin/users/u1/strikes', { reason: 'x' }],
      ['put', '/admin/business-rules/K', { value: 1 }],
      ['post', '/admin/promo-codes', { code: 'ABC', percent: 10 }],
      ['post', '/admin/cities', { name: 'X', country: 'US' }],
      ['post', '/admin/cms/ideas', { title: 'a', body: 'b' }],
      ['patch', '/admin/cms/legal/terms', { body: 'x' }],
      ['post', '/admin/admins', { email: 'n@x.test', password: 'password123', role: 'ADMIN' }],
    ];
    for (const [m, p, b] of blocked) expect((await send(m, p, b)).status, `${m} ${p}`).toBe(403);
    for (const p of ['/admin/business-rules', '/admin/cms/ideas', '/admin/admins', '/admin/payouts']) {
      expect((await get(p)).status, p).toBe(403);
    }
    expect(AdminService.resolveDispute).not.toHaveBeenCalled();
    expect(db.idea.create).not.toHaveBeenCalled();
    expect(db.adminUser.create).not.toHaveBeenCalled();
  });
});

describe('moderation queue', () => {
  it('SUPPORT can view the queue but not approve or remove', async () => {
    as('SUPPORT');
    expect((await get('/admin/moderation')).status).toBe(200);
    expect((await send('post', '/admin/moderation/m1/approve')).status).toBe(403);
    expect((await send('post', '/admin/moderation/m1/remove', { reason: 'nudity' })).status).toBe(403);
    expect(ModerationAdminService.approve).not.toHaveBeenCalled();
    expect(ModerationAdminService.remove).not.toHaveBeenCalled();
  });

  it('ADMIN can approve and remove', async () => {
    as('ADMIN');
    expect((await send('post', '/admin/moderation/m1/approve')).status).toBe(200);
    expect((await send('post', '/admin/moderation/m1/remove', { reason: 'nudity' })).status).toBe(200);
    expect(ModerationAdminService.approve).toHaveBeenCalledWith('a1', 'm1');
    expect(ModerationAdminService.remove).toHaveBeenCalledWith('a1', 'm1', 'nudity');
  });
});

describe('ADMIN role', () => {
  beforeEach(() => as('ADMIN'));

  it('can resolve disputes and read rules', async () => {
    expect((await send('post', '/admin/disputes/b1/resolve', { resolution: 'REFUND' })).status).toBe(200);
    expect((await get('/admin/business-rules')).status).toBe(200);
  });

  it('cannot manage admin accounts', async () => {
    expect((await get('/admin/admins')).status).toBe(403);
    expect((await send('patch', '/admin/admins/a2', { role: 'ADMIN' })).status).toBe(403);
    expect((await send('delete', '/admin/admins/a2')).status).toBe(403);
    expect((await send('post', '/admin/admins/a2/reset-2fa')).status).toBe(403);
  });

  it('GET /admin/me returns the role', async () => {
    expect((await get('/admin/me')).body.data.role).toBe('ADMIN');
  });

  it('creates a support account and audits it', async () => {
    db.adminUser.findUnique.mockImplementation(async ({ where = {} }: any = {}) => (where.email === 'staff@x.test' ? { id: 'a1', role: 'OWNER', totpEnabledAt: new Date(1000) } : null));
    db.user.findUnique.mockImplementation(async ({ where = {} }: any = {}) => (where.id ? { id: where.id, email: 'staff@x.test', role: 'ADMIN', deletedAt: null } : null));
    db.adminUser.create.mockResolvedValue({ id: 'a2', email: 'n@x.test', role: 'SUPPORT', createdAt: new Date() });
    const res = await send('post', '/admin/admins', { email: 'N@x.test', password: 'password123', role: 'SUPPORT' });
    expect(res.status).toBe(201);
    expect(res.body.data.role).toBe('SUPPORT');
    const userData = db.user.create.mock.calls[0][0].data;
    expect(userData.role).toBe('ADMIN');
    expect(userData.passwordHash).not.toBe('password123');
    expect(db.auditLog.create).toHaveBeenCalled();
  });

  it('cannot demote itself', async () => {
    db.adminUser.findUnique.mockImplementation(async () => ({ id: 'a1', email: 'staff@x.test', role: 'OWNER', totpEnabledAt: new Date(1000) }));
    expect((await send('patch', '/admin/admins/a1', { role: 'SUPPORT' })).status).toBe(400);
  });

  it('an owner changes another admin role', async () => {
    as('OWNER');
    db.adminUser.findMany.mockResolvedValue([{ id: 'a1', email: 'staff@x.test' }]);
    db.adminUser.update.mockResolvedValue({ id: 'a2', email: 'b@x.test', role: 'ADMIN', createdAt: new Date() });
    const res = await send('patch', '/admin/admins/a2', { role: 'ADMIN' });
    expect(res.status).toBe(200);
    expect(db.adminUser.update).toHaveBeenCalledWith(expect.objectContaining({ data: { role: 'ADMIN' } }));
  });

  it('CMS: creates an idea and publishes a legal page with a timestamp', async () => {
    db.idea.create.mockResolvedValue({ id: 'i1' });
    expect((await send('post', '/admin/cms/ideas', { title: 'Reel', body: 'Try a reel' })).status).toBe(201);
    db.legalPage.findUnique.mockResolvedValue({ slug: 'terms' });
    db.legalPage.update.mockResolvedValue({ slug: 'terms' });
    expect((await send('patch', '/admin/cms/legal/terms', { body: '# hi', published: true })).status).toBe(200);
    expect(db.legalPage.update.mock.calls[0][0].data.publishedAt).toBeInstanceOf(Date);
    expect(db.legalPage.update.mock.calls[0][0].data.published).toBeUndefined();
  });
});

describe('public content routes', () => {
  it('lists only published ideas without auth', async () => {
    db.idea.findMany.mockResolvedValue([{ id: 'i1' }]);
    const res = await request(app).get(`${api}/content/ideas`);
    expect(res.status).toBe(200);
    expect(db.idea.findMany.mock.calls[0][0].where.published).toBe(true);
  });

  it('lists perks that are published and not expired', async () => {
    db.perk.findMany.mockResolvedValue([]);
    expect((await request(app).get(`${api}/content/perks`)).status).toBe(200);
    const where = db.perk.findMany.mock.calls[0][0].where;
    expect(where.published).toBe(true);
    expect(where.OR).toEqual([{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }]);
  });

  it('returns a published legal page, 404 for unpublished or missing', async () => {
    db.legalPage.findUnique.mockResolvedValueOnce({ slug: 'terms', title: 'T', body: 'b', publishedAt: new Date() });
    expect((await request(app).get(`${api}/content/legal/terms`)).body.data.slug).toBe('terms');
    db.legalPage.findUnique.mockResolvedValueOnce({ slug: 'terms', publishedAt: null });
    expect((await request(app).get(`${api}/content/legal/terms`)).status).toBe(404);
    db.legalPage.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).get(`${api}/content/legal/nope`)).status).toBe(404);
  });
});
