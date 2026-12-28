import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => {
  const fn = () => vi.fn();
  const d: any = {
    genre: { count: fn() },
    creatorGenre: { count: fn(), deleteMany: fn(), createMany: fn() },
    userGenre: { deleteMany: fn(), createMany: fn() },
    creatorProfile: { findUnique: fn(), update: fn(), create: fn(), updateMany: fn(), count: async () => 0 },
    creatorAccessRedemption: { count: async () => 0 },
    businessRule: { findUnique: async () => null },
    $queryRaw: async () => [],
    user: { findUnique: fn(), update: fn() },
    portfolioItem: { count: fn() },
  };
  d.$transaction = vi.fn(async (cb: (tx: any) => unknown) => cb(d));
  return d;
});
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/ruleNumber', () => ({ ruleNumber: vi.fn(async () => 3) }));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn(async () => true) }));
vi.mock('../src/modules/CreatorAccess/creatorAccess.service', () => ({ canReapplyAt: vi.fn(async () => null), accessFor: vi.fn(async () => null) }));

import { Prisma } from '../generated/prisma/client';
import {
  assertActiveGenres, genreIdsSql, genreTextSql, replaceCreatorGenres, replaceUserGenres, tagsOf, textWords,
} from '../src/modules/Genre/genre.links';
import { CreatorProfileValidation } from '../src/modules/CreatorProfile/creatorProfile.validation';
import { ProfileValidation } from '../src/modules/Profile/profile.validation';
import { creatorsQuerySchema, searchQuerySchema } from '../src/modules/Discovery/discovery.validation';
import { assertCreatorReady } from '../src/modules/CreatorSetup/creatorSetup.readiness';
import { CreatorSetupService } from '../src/modules/CreatorSetup/creatorSetup.service';
import { CreatorProfileService } from '../src/modules/CreatorProfile/creatorProfile.service';
import { ProfileService } from '../src/modules/Profile/profile.service';
import { toTeaser } from '../src/modules/Discovery/discovery.service';

const link = (id: string, name: string, position = 0) => ({ genre: { id, name, position } });
const ids = (n: number) => Array.from({ length: n }, (_, i) => `g${i}`);

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (cb: (tx: any) => unknown) => cb(db));
});

describe('tags', () => {
  it('sorts by position then name and tolerates missing links', () => {
    expect(tagsOf([link('b', 'Beauty', 2), link('a', 'Travel', 1), link('c', 'Art', 2)])).toEqual([
      { id: 'a', name: 'Travel' }, { id: 'c', name: 'Art' }, { id: 'b', name: 'Beauty' },
    ]);
    expect(tagsOf(undefined)).toEqual([]);
  });
});

describe('validation', () => {
  it('creator genreIds: 1 to 5, no repeats', () => {
    const ok = (g: string[]) => CreatorProfileValidation.update.safeParse({ body: { genreIds: g } }).success;
    expect(ok(ids(1))).toBe(true);
    expect(ok(ids(5))).toBe(true);
    expect(ok([])).toBe(false);
    expect(ok(ids(6))).toBe(false);
    expect(ok(['a', 'a'])).toBe(false);
    expect(CreatorProfileValidation.create.safeParse({ body: { displayName: 'A', genreIds: ids(2) } }).success).toBe(true);
  });
  it('client genreIds: 0 to 20, no repeats', () => {
    const ok = (g: string[]) => ProfileValidation.updateMe.safeParse({ body: { genreIds: g } }).success;
    expect(ok([])).toBe(true);
    expect(ok(ids(20))).toBe(true);
    expect(ok(ids(21))).toBe(false);
    expect(ok(['a', 'a'])).toBe(false);
    expect(ProfileValidation.updateMe.safeParse({ body: { interests: ['Old'] } }).success).toBe(true); // old field still works
  });
  it('query genreIds: comma list, max 20', () => {
    const base = { lat: '1', lng: '2' };
    expect(creatorsQuerySchema.parse({ ...base, genreIds: 'a, b,,a' }).genreIds).toEqual(['a', 'b']);
    expect(creatorsQuerySchema.parse(base).genreIds).toBeUndefined();
    expect(creatorsQuerySchema.safeParse({ ...base, genreIds: ids(21).join(',') }).success).toBe(false);
    expect(searchQuerySchema.parse({ ...base, q: 'x', genreIds: 'a' }).genreIds).toEqual(['a']);
  });
});

describe('links', () => {
  it('400 INVALID_GENRES for unknown, removed or repeated ids', async () => {
    db.genre.count.mockResolvedValue(1);
    const err: any = await assertActiveGenres(db, ['a', 'b']).catch((e) => e);
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe('INVALID_GENRES');
    expect(((await assertActiveGenres(db, ['a', 'a']).catch((e) => e)) as any).code).toBe('INVALID_GENRES');
    expect(await assertActiveGenres(db, ['a'])).toBeUndefined();
    expect(db.genre.count).toHaveBeenCalledWith({ where: { id: { in: ['a'] }, active: true } });
  });

  it('replace keeps links to removed genres and writes the new list', async () => {
    db.genre.count.mockResolvedValue(2);
    await replaceCreatorGenres(db, 'cp1', ['a', 'b']);
    expect(db.creatorGenre.deleteMany).toHaveBeenCalledWith({ where: { creatorId: 'cp1', genre: { active: true } } });
    expect(db.creatorGenre.createMany).toHaveBeenCalledWith({ data: [{ creatorId: 'cp1', genreId: 'a' }, { creatorId: 'cp1', genreId: 'b' }], skipDuplicates: true });
    await replaceUserGenres(db, 'u1', []);
    expect(db.userGenre.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1', genre: { active: true } } });
    expect(db.userGenre.createMany).not.toHaveBeenCalled();
  });
});

describe('search SQL', () => {
  it('words drop "and" and repeats', () => {
    expect(textWords('Fitness and Coach, fitness')).toEqual(['fitness', 'coach']);
    expect(textWords('and')).toEqual([]);
  });

  it('user text is only a parameter, LIKE characters are escaped, short text is not a prefix', () => {
    const evil = "50%_\\' OR 1=1 --";
    const q = genreTextSql(evil)!;
    expect(q.sql).not.toContain('OR 1=1');
    expect(q.sql).not.toContain(evil.toLowerCase());
    expect(q.values).toContain("50\\%\\_\\\\' or 1=1 --%");
    expect(q.sql).toContain('"active" = true');
    expect(genreTextSql('fi')!.sql).not.toContain('LIKE');
    expect(genreTextSql('fit')!.sql).toContain('LIKE');
    expect(genreTextSql('   ')).toBeNull();
  });

  it('genre ids filter is a parameter and checks active', () => {
    const q = genreIdsSql(['a', "b'; drop"]);
    expect(q.values).toEqual([['a', "b'; drop"]]);
    expect(q.sql).toContain('"active" = true');
    expect(q).toBeInstanceOf(Prisma.Sql);
  });
});

describe('readiness', () => {
  const ready = () => {
    db.user.findUnique.mockImplementation(async (a: any) =>
      a.select?.lat ? { lat: 1, lng: 2, homeCity: 'Miami' } : { avatarUrl: 'x', idStatus: 'VERIFIED', blueCheck: true });
    db.creatorProfile.findUnique.mockResolvedValue({ displayName: 'Ana', city: 'Miami', bio: 'b', payoutReady: true, _count: { portfolio: 3 } });
  };

  it('submit needs a genre: missing key sits after bio', async () => {
    ready();
    db.creatorGenre.count.mockResolvedValue(0);
    const err: any = await assertCreatorReady('u1', { needPosition: true, needGenres: true }).catch((e) => e);
    expect(err.code).toBe('CREATOR_NOT_READY');
    expect(err.data.missing).toEqual(['genres']);
    db.creatorGenre.count.mockResolvedValue(2);
    await expect(assertCreatorReady('u1', { needPosition: true, needGenres: true })).resolves.toBeTruthy();
    expect(db.creatorGenre.count).toHaveBeenCalledWith({ where: { creator: { userId: 'u1' }, genre: { active: true } } });
  });

  it('admin approval does not ask for genres, so an earlier PENDING profile still goes through', async () => {
    ready();
    db.creatorGenre.count.mockResolvedValue(0);
    await expect(assertCreatorReady('u1')).resolves.toBeTruthy();
    expect(db.creatorGenre.count).not.toHaveBeenCalled();
  });

  it('checklist has a genres key after bio; no genre means not done', async () => {
    db.user.findUnique.mockResolvedValue({ avatarUrl: 'x', idStatus: 'VERIFIED', blueCheck: true, lat: 1, lng: 2 });
    db.creatorProfile.findUnique.mockResolvedValue({ displayName: 'A', skills: ['s'], city: 'c', bio: 'b', payoutReady: true, _count: { portfolio: 3 } });
    db.creatorGenre.count.mockResolvedValue(0);
    const none = await CreatorSetupService.getChecklist('u1');
    expect(none.items.map((i) => i.key)).toEqual(['profile', 'photo', 'bio', 'genres', 'portfolio', 'id', 'payout']);
    expect(none.items.find((i) => i.key === 'genres')?.done).toBe(false);
    expect(none.done).toBe(false);
    db.creatorGenre.count.mockResolvedValue(1);
    const one = await CreatorSetupService.getChecklist('u1');
    expect(one.items.find((i) => i.key === 'genres')?.done).toBe(true);
    expect(one.done).toBe(true);
  });
});

describe('profile writes', () => {
  it('PATCH creator with genreIds replaces links in a transaction and leaves status alone', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'cp1', userId: 'u1', availability: {} });
    db.genre.count.mockResolvedValue(1);
    db.creatorProfile.update.mockResolvedValue({ id: 'cp1', status: 'APPROVED', genres: [link('g1', 'Fitness')] });
    const out: any = await CreatorProfileService.update('u1', { genreIds: ['g1'] });
    expect(db.$transaction).toHaveBeenCalled();
    expect(db.creatorGenre.createMany).toHaveBeenCalled();
    expect(db.creatorProfile.update.mock.calls[0][0].data).not.toHaveProperty('genreIds');
    expect(db.creatorProfile.update.mock.calls[0][0].data).not.toHaveProperty('status');
    expect(out.genres).toEqual([{ id: 'g1', name: 'Fitness' }]);
  });

  it('PATCH creator with a removed genre is 400 and writes nothing', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'cp1', userId: 'u1', availability: {} });
    db.genre.count.mockResolvedValue(0);
    const err: any = await CreatorProfileService.update('u1', { genreIds: ['gone'] }).catch((e) => e);
    expect(err.code).toBe('INVALID_GENRES');
    expect(db.creatorProfile.update).not.toHaveBeenCalled();
  });

  it('POST creator creates the links with the profile', async () => {
    db.creatorProfile.findUnique.mockResolvedValue(null);
    db.user.findUnique.mockResolvedValue({ idStatus: 'NONE' });
    db.genre.count.mockResolvedValue(2);
    db.creatorProfile.create.mockResolvedValue({ id: 'cp1', genres: [link('a', 'Art'), link('b', 'Beauty')] });
    const out: any = await CreatorProfileService.create('u1', { displayName: 'Ana', genreIds: ['a', 'b'] });
    expect(db.creatorProfile.create.mock.calls[0][0].data.genres).toEqual({ create: [{ genreId: 'a' }, { genreId: 'b' }] });
    expect(out.genres.map((g: any) => g.name)).toEqual(['Art', 'Beauty']);
  });

  it('GET /creator/me has genres', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'cp1', genres: [link('a', 'Art')] });
    expect(((await CreatorProfileService.getOwnView('u1')) as any).genres).toEqual([{ id: 'a', name: 'Art' }]);
  });

  it('PATCH /me sets client genres; interests still saved for old apps', async () => {
    db.genre.count.mockResolvedValue(1);
    db.user.update.mockResolvedValue({ id: 'u1', interests: ['Old'], genres: [link('a', 'Art')] });
    const out: any = await ProfileService.updateMe('u1', { genreIds: ['a'], interests: ['Old'] });
    expect(db.userGenre.createMany).toHaveBeenCalled();
    expect(db.user.update.mock.calls[0][0].data).toEqual({ interests: ['Old'] });
    expect(out.genres).toEqual([{ id: 'a', name: 'Art' }]);
    expect(out.interests).toEqual(['Old']);
  });
});

describe('locked teaser', () => {
  it('carries no genres', () => {
    const t = toTeaser({ skills: ['Photo'], distanceM: 5000, lat: 1, lng: 2, genres: [link('a', 'Art')] } as any);
    expect(Object.keys(t).sort()).toEqual(['blurredPhoto', 'distanceMi', 'lat', 'lng', 'locked', 'role']);
  });
});
