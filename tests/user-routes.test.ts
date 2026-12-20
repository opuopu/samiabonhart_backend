import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

const db = vi.hoisted(() => ({
  adminUser: { findUnique: vi.fn() },
  user: { findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));

import app from '../src/app';

const ROW = { id: 'target', email: 't@x.test', handle: 'target', displayName: 'T', role: 'CLIENT', deletedAt: null, passwordHash: 'SECRET-HASH' };

/** Like Prisma: honours `select` and `omit`, so a query that forgets both leaks the hash. */
const shape = (row: Record<string, unknown>, args: { select?: Record<string, boolean>; omit?: Record<string, boolean> }) =>
  Object.fromEntries(Object.entries(row).filter(([k]) => (args.select ? args.select[k] : !args.omit?.[k])));

let role = 'CLIENT';
const call = (method: 'get' | 'post' | 'patch' | 'delete', path: string) =>
  request(app)[method](`/api/v1${path}`).set('Authorization', jwt.sign({ id: 'me', role, mfa: 1000 }, 'test-secret'));

beforeEach(() => {
  vi.clearAllMocks();
  const one = async (a: any) => shape(a.where?.id === 'me' ? { ...ROW, id: 'me', role } : ROW, a);
  db.user.findUnique.mockImplementation(one);
  db.user.create.mockImplementation(async (a: any) => shape(ROW, a));
  db.user.update.mockImplementation(one);
  db.user.delete.mockImplementation(one);
  db.user.findMany.mockImplementation(async (a: any) => [shape(ROW, a)]);
  db.user.count.mockResolvedValue(1);
  db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'ADMIN', totpEnabledAt: new Date(1000) });
});

describe('/users is admin only', () => {
  it.each(['CLIENT', 'CREATOR', 'BOTH'])('%s gets 403 on GET /users and GET /users/:id', async (r) => {
    role = r;
    for (const path of ['/users', '/users/target', '/users/me']) {
      const res = await call('get', path);
      expect(res.status).toBe(403);
      expect(res.text).not.toContain('t@x.test');
    }
    expect(db.user.findMany).not.toHaveBeenCalled();
  });

  it('a guest gets 401', async () => {
    expect((await request(app).get('/api/v1/users/target')).status).toBe(401);
  });

  it('no admin response contains the password hash', async () => {
    role = 'ADMIN';
    const all = [
      await call('get', '/users'),
      await call('get', '/users/target'),
      await call('post', '/users').send({ displayName: 'Tee', handle: 'target', email: 't@x.test', password: 'Passw0rd!x' }),
      await call('patch', '/users/target').send({ displayName: 'Tee' }),
      await call('delete', '/users/target'),
    ];
    for (const res of all) {
      expect(res.status, res.text).toBeLessThan(300);
      expect(res.text).not.toMatch(/passwordHash|SECRET-HASH/);
    }
    expect(all[1].body.data.email).toBe('t@x.test');
  });

  it.each(['SUPPORT', 'DEVELOPER'])('%s staff cannot use these routes', async (staffRole) => {
    role = 'ADMIN';
    db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: staffRole, totpEnabledAt: new Date(1000) });
    expect((await call('patch', '/users/target').send({ displayName: 'Tee' })).status).toBe(403);
    expect((await call('delete', '/users/target')).status).toBe(403);
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.delete).not.toHaveBeenCalled();
  });

  it('never makes, changes or deletes a staff account', async () => {
    role = 'ADMIN';
    expect((await call('post', '/users').send({ displayName: 'T', handle: 'tee', email: 't@x.test', password: 'Passw0rd!x', role: 'ADMIN' })).status).toBe(400);
    expect((await call('patch', '/users/target').send({ role: 'ADMIN' })).status).toBe(400);
    expect((await call('patch', '/users/me').send({ password: 'Passw0rd!x' })).status).toBe(400);
    db.user.findUnique.mockImplementation(async () => ({ ...ROW, role: 'ADMIN' }));
    expect((await call('delete', '/users/target')).status).toBe(400);
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.delete).not.toHaveBeenCalled();
  });
});
