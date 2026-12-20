import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

const h = vi.hoisted(() => {
  const model = (...fns: string[]) => Object.fromEntries(fns.map((f) => [f, vi.fn()]));
  const db: Record<string, any> = {
    user: model('findUnique'),
    adminUser: model('findUnique'),
    auditLog: model('create'),
    genre: model('findMany', 'findFirst', 'findUnique', 'create', 'update', 'aggregate'),
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  return { db, adminRole: 'ADMIN' };
});
vi.mock('../src/lib/prisma', () => ({ prisma: h.db }));

import app from '../src/app';

const db = h.db;
const tokenFor = (id: string, role: string) => `Bearer ${jwt.sign({ id, email: `${id}@x.test`, role, mfa: 1000 }, 'test-secret')}`;
const staff = () => tokenFor('staff', 'ADMIN');
const api = (m: 'get' | 'post' | 'patch', p: string, auth?: string) => {
  const r = request(app)[m](`/api/v1${p}`);
  return auth ? r.set('Authorization', auth) : r;
};
const audits = () => db.auditLog.create.mock.calls.map((c: any) => c[0].data);
const genre = (extra: object = {}) => ({ id: 'g1', name: 'Fitness', synonyms: ['workout'], position: 1, active: true, ...extra });
const clash = () => Object.assign(new Error('dup'), { code: 'P2002' });

beforeEach(() => {
  vi.resetAllMocks();
  h.adminRole = 'ADMIN';
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.user.findUnique.mockImplementation(async ({ where }: any) => ({ id: where.id, email: `${where.id}@x.test`, role: 'ADMIN', deletedAt: null }));
  db.adminUser.findUnique.mockImplementation(async () => ({ id: 'a1', email: 'staff@x.test', role: h.adminRole, active: true, totpEnabledAt: new Date(1000) }));
  db.genre.aggregate.mockResolvedValue({ _max: { position: 20 } });
  db.genre.create.mockImplementation(async ({ data }: any) => ({ id: 'new', active: true, ...data }));
  db.genre.update.mockImplementation(async ({ where, data }: any) => ({ ...genre({ id: where.id }), ...data }));
});

describe('GET /genres', () => {
  it('is public, active only, cached for 60 seconds', async () => {
    db.genre.findMany.mockResolvedValue([{ id: 'g1', name: 'Fitness', synonyms: ['workout'] }]);
    const r = await api('get', '/genres').expect(200);
    expect(r.body.data).toEqual([{ id: 'g1', name: 'Fitness', synonyms: ['workout'] }]);
    expect(r.headers['cache-control']).toContain('max-age=60');
    const q = db.genre.findMany.mock.calls[0][0];
    expect(q.where).toEqual({ active: true });
    expect(q.orderBy).toEqual([{ position: 'asc' }, { name: 'asc' }]);
  });
});

describe('GET /admin/genres', () => {
  it('has counts, removed last, and every staff role may read', async () => {
    db.genre.findMany.mockResolvedValue([genre(), genre({ id: 'g2', name: 'Old', active: false })]);
    db.$queryRaw.mockResolvedValueOnce([{ id: 'g1', n: 4 }]).mockResolvedValueOnce([{ id: 'g1', n: 9 }, { id: 'g2', n: 1 }]);
    h.adminRole = 'SUPPORT';
    const r = await api('get', '/admin/genres', staff()).expect(200);
    expect(r.body.data).toEqual([
      { ...genre(), creators: 4, clients: 9 },
      { ...genre({ id: 'g2', name: 'Old', active: false }), creators: 0, clients: 1 },
    ]);
    expect(db.genre.findMany.mock.calls[0][0].orderBy[0]).toEqual({ active: 'desc' });
  });

  it('needs a staff login', async () => {
    await api('get', '/admin/genres').expect(401);
  });
});

describe('POST /admin/genres', () => {
  it('adds a genre at the end, synonyms lower case and unique, audited', async () => {
    db.genre.findFirst.mockResolvedValue(null);
    const r = await api('post', '/admin/genres', staff()).send({ name: ' Pet photos ', synonyms: ['Dogs', 'dogs', 'cats'] }).expect(201);
    expect(r.body.data).toMatchObject({ name: 'Pet photos', synonyms: ['dogs', 'cats'], position: 21 });
    expect(db.genre.findFirst.mock.calls[0][0].where.name).toEqual({ equals: 'Pet photos', mode: 'insensitive' });
    expect(audits()[0]).toMatchObject({ action: 'GENRE_CREATE', adminId: 'a1' });
  });

  it('puts a removed genre back, keeps its synonyms unless new ones come', async () => {
    db.genre.findFirst.mockResolvedValue(genre({ id: 'old', active: false }));
    await api('post', '/admin/genres', staff()).send({ name: 'FITNESS' }).expect(200);
    expect(db.genre.update.mock.calls[0][0]).toEqual({ where: { id: 'old' }, data: { name: 'FITNESS', active: true } });
    await api('post', '/admin/genres', staff()).send({ name: 'Fitness', synonyms: ['gym'] }).expect(200);
    expect(db.genre.update.mock.calls[1][0].data).toMatchObject({ active: true, synonyms: ['gym'] });
    expect(db.genre.create).not.toHaveBeenCalled();
    expect(audits().map((a: any) => a.action)).toEqual(['GENRE_RESTORE', 'GENRE_RESTORE']);
  });

  it('409 GENRE_EXISTS for an active name in any case', async () => {
    db.genre.findFirst.mockResolvedValue(genre());
    const r = await api('post', '/admin/genres', staff()).send({ name: 'fITNESS' }).expect(409);
    expect(r.body.code).toBe('GENRE_EXISTS');
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it('409 GENRE_EXISTS when two requests meet at the unique index', async () => {
    db.genre.findFirst.mockResolvedValue(null);
    db.genre.create.mockRejectedValue(clash());
    expect((await api('post', '/admin/genres', staff()).send({ name: 'Travel' }).expect(409)).body.code).toBe('GENRE_EXISTS');
  });
});

describe('PATCH /admin/genres/:id', () => {
  it('renames, changes close words and position, audited', async () => {
    db.genre.findUnique.mockResolvedValue({ id: 'g1' });
    db.genre.findFirst.mockResolvedValue(null);
    const r = await api('patch', '/admin/genres/g1', staff()).send({ name: 'Fit life', synonyms: ['Gym'], position: 3 }).expect(200);
    expect(r.body.data).toMatchObject({ id: 'g1', name: 'Fit life', synonyms: ['gym'], position: 3 });
    expect(db.genre.findFirst.mock.calls[0][0].where.NOT).toEqual({ id: 'g1' });
    expect(audits()[0]).toMatchObject({ action: 'GENRE_UPDATE', target: 'genre:g1' });
  });

  it('removes and puts back with active', async () => {
    db.genre.findUnique.mockResolvedValue({ id: 'g1' });
    expect((await api('patch', '/admin/genres/g1', staff()).send({ active: false }).expect(200)).body.data.active).toBe(false);
    expect((await api('patch', '/admin/genres/g1', staff()).send({ active: true }).expect(200)).body.data.active).toBe(true);
    expect(db.genre.update.mock.calls[0][0].data).toEqual({ active: false });
  });

  it('409 for a name that another genre has, also from the unique index', async () => {
    db.genre.findUnique.mockResolvedValue({ id: 'g1' });
    db.genre.findFirst.mockResolvedValue({ id: 'g2' });
    expect((await api('patch', '/admin/genres/g1', staff()).send({ name: 'Food' }).expect(409)).body.code).toBe('GENRE_EXISTS');
    db.genre.findFirst.mockResolvedValue(null);
    db.genre.update.mockRejectedValue(clash());
    expect((await api('patch', '/admin/genres/g1', staff()).send({ name: 'Food' }).expect(409)).body.code).toBe('GENRE_EXISTS');
  });

  it('404 for an unknown genre', async () => {
    db.genre.findUnique.mockResolvedValue(null);
    await api('patch', '/admin/genres/nope', staff()).send({ active: false }).expect(404);
  });
});

describe('roles', () => {
  it.each(['SUPPORT', 'DEVELOPER'])('%s cannot write', async (role) => {
    h.adminRole = role;
    await api('post', '/admin/genres', staff()).send({ name: 'Travel' }).expect(403);
    await api('patch', '/admin/genres/g1', staff()).send({ active: false }).expect(403);
    expect(db.genre.create).not.toHaveBeenCalled();
    expect(db.genre.update).not.toHaveBeenCalled();
  });

  it.each(['OWNER', 'ADMIN'])('%s can write', async (role) => {
    h.adminRole = role;
    db.genre.findFirst.mockResolvedValue(null);
    await api('post', '/admin/genres', staff()).send({ name: 'Travel' }).expect(201);
  });

  it('every staff role reads the report', async () => {
    for (const role of ['SUPPORT', 'DEVELOPER', 'OWNER']) {
      h.adminRole = role;
      db.genre.findMany.mockResolvedValue([]);
      db.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ n: 0 }]);
      await api('get', '/admin/genres/report', staff()).expect(200);
    }
  });
});

describe('validation', () => {
  it.each([
    ['name too short', { name: 'a' }],
    ['name too long', { name: 'x'.repeat(41) }],
    ['no name', {}],
    ['31 close words', { name: 'Travel', synonyms: Array.from({ length: 31 }, (_, i) => `word${i}`) }],
    ['close word too short', { name: 'Travel', synonyms: ['a'] }],
    ['close word too long', { name: 'Travel', synonyms: ['x'.repeat(41)] }],
    ['unknown field', { name: 'Travel', active: false }],
  ])('POST refuses %s', async (_n, body) => {
    await api('post', '/admin/genres', staff()).send(body).expect(400);
    expect(db.genre.create).not.toHaveBeenCalled();
  });

  it.each([{}, { name: 'x' }, { position: -1 }, { position: 1.5 }, { active: 'no' }, { color: 'red' }])('PATCH refuses %j', async (body) => {
    await api('patch', '/admin/genres/g1', staff()).send(body).expect(400);
    expect(db.genre.update).not.toHaveBeenCalled();
  });

  it('accepts 30 close words and a 2 and 40 letter name', async () => {
    db.genre.findFirst.mockResolvedValue(null);
    await api('post', '/admin/genres', staff()).send({ name: 'ab', synonyms: Array.from({ length: 30 }, (_, i) => `word${i}`) }).expect(201);
    await api('post', '/admin/genres', staff()).send({ name: 'x'.repeat(40) }).expect(201);
  });
});

describe('GET /admin/genres/report', () => {
  it('is not taken by :id, groups cities with normal capitals, and counts creators without a genre', async () => {
    db.genre.findMany.mockResolvedValue([{ id: 'g1', name: 'Fitness' }, { id: 'g2', name: 'Food' }]);
    db.$queryRaw
      .mockResolvedValueOnce([
        { id: 'g1', city: 'austin', creators: 3 },
        { id: 'g1', city: 'new york', creators: 5 },
        { id: 'g1', city: '', creators: 2 },
      ])
      .mockResolvedValueOnce([{ n: 7 }]);
    const r = await api('get', '/admin/genres/report', staff()).expect(200);
    expect(r.body.data).toEqual({
      genres: [
        { id: 'g1', name: 'Fitness', total: 10, cities: [{ city: 'New York', creators: 5 }, { city: 'Austin', creators: 3 }] },
        { id: 'g2', name: 'Food', total: 0, cities: [] },
      ],
      withoutGenre: 7,
    });
    expect(db.genre.findUnique).not.toHaveBeenCalled();
    expect(db.genre.findMany.mock.calls[0][0].where).toEqual({ active: true });
  });
});
