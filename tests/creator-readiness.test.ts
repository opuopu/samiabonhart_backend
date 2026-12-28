import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

const h = vi.hoisted(() => ({ db: null as any, genres: 1 }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/tell', () => ({ tell: vi.fn() }));
vi.mock('../src/modules/Trusted/trusted.service', () => ({ refreshTrusted: vi.fn(async () => false) }));
vi.mock('../src/modules/Discovery/discovery.emptyState', () => ({ notifyCreatorJoined: vi.fn(async () => 0) }));

import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { BUSINESS_RULE_DEFAULTS } from '../src/lib/businessRuleKeys';
import { AdminService } from '../src/modules/Admin/admin.service';
import { CreatorProfileService } from '../src/modules/CreatorProfile/creatorProfile.service';
import { CreatorProfileValidation } from '../src/modules/CreatorProfile/creatorProfile.validation';
import { CreatorSetupService } from '../src/modules/CreatorSetup/creatorSetup.service';

const USER = 'creator-user-1';
const CP = 'creator-1';

/** The fakes ignore select/include: add the bits the code reads (_count, user relation). */
function withRelations(db: any) {
  db.portfolioItem = table('portfolioItem');
  db.creatorAccessRedemption = table('creatorAccessRedemption');
  db.creatorGenre = { count: async () => h.genres };
  const find = db.creatorProfile.findUnique;
  db.creatorProfile.findUnique = async (args: any) => {
    const r = await find(args);
    if (!r) return r;
    const portfolio = db.portfolioItem.rows.filter((p: any) => p.creatorId === r.id);
    return { ...r, _count: { portfolio: portfolio.length }, user: { creatorAccessRedemption: null } };
  };
  db.creatorProfile.findMany = async () =>
    db.creatorProfile.rows.map((r: any) => ({
      ...r,
      portfolio: db.portfolioItem.rows.filter((p: any) => p.creatorId === r.id),
      user: { ...db.user.rows.find((u: any) => u.id === r.userId), creatorAccessRedemption: null },
    }));
  return db;
}

async function seedCreator(o: { photo?: boolean; bio?: string; items?: number; id?: boolean; payout?: boolean; status?: string; position?: boolean } = {}) {
  await h.db.user.create({
    data: { id: USER, avatarUrl: o.photo === false ? null : 'https://cdn.test/me.jpg', idStatus: o.id === false ? 'NONE' : 'VERIFIED', blueCheck: o.id !== false, ...(o.position === false ? { lat: null, lng: null } : { lat: 53.8, lng: -1.55 }) },
  });
  await h.db.creatorProfile.create({
    data: {
      id: CP, userId: USER, displayName: 'Ana', skills: ['Photo'], city: 'Leeds', bio: o.bio ?? 'Portraits and events',
      status: o.status ?? 'DRAFT', idStatus: o.id === false ? 'NONE' : 'VERIFIED', payoutReady: o.payout !== false, declinedAt: null,
    },
  });
  for (let i = 0; i < (o.items ?? 3); i++) await h.db.portfolioItem.create({ data: { creatorId: CP, mediaUrl: `https://cdn.test/${i}.jpg`, kind: 'PHOTO' } });
}

beforeEach(() => {
  h.genres = 1; // active genres the creator picked
  h.db = withRelations(makeDb());
  clearBusinessRuleCache();
});

describe('CREATOR_MIN_PORTFOLIO', () => {
  it('defaults to 3', () => expect(BUSINESS_RULE_DEFAULTS.CREATOR_MIN_PORTFOLIO.value).toBe(3));
});

describe('setup checklist', () => {
  it('adds photo, bio and portfolio {count,min} next to profile, id and payout', async () => {
    await seedCreator({ photo: false, bio: '  ', items: 1 });
    const c = await CreatorSetupService.getChecklist(USER);
    expect(c.items.map((i) => i.key)).toEqual(['profile', 'photo', 'bio', 'genres', 'portfolio', 'id', 'payout']);
    expect(c.items.find((i) => i.key === 'portfolio')).toEqual({ key: 'portfolio', done: false, count: 1, min: 3 });
    expect(c.items.find((i) => i.key === 'photo')?.done).toBe(false);
    expect(c.items.find((i) => i.key === 'bio')?.done).toBe(false);
    expect(c.done).toBe(false);
  });

  it('done when everything is in place; min comes from the BusinessRule', async () => {
    await h.db.businessRule.create({ data: { key: 'CREATOR_MIN_PORTFOLIO', value: 2 } });
    await seedCreator({ items: 2 });
    const c = await CreatorSetupService.getChecklist(USER);
    expect(c.items.find((i) => i.key === 'portfolio')).toEqual({ key: 'portfolio', done: true, count: 2, min: 2 });
    expect(c.done).toBe(true);
  });
});

describe('setup steps (profile, specialties, gear, work, prices)', () => {
  it('profile item is done with name and place only: skills and availability are not needed', async () => {
    await seedCreator();
    h.db.creatorProfile.rows[0].skills = [];
    h.db.creatorProfile.rows[0].availability = {};
    const c = await CreatorSetupService.getChecklist(USER);
    expect(c.items.find((i) => i.key === 'profile')?.done).toBe(true);
    expect(c.done).toBe(true);
  });

  it('submit works without skills', async () => {
    await seedCreator();
    h.db.creatorProfile.rows[0].skills = [];
    await CreatorProfileService.submit(USER);
    expect(h.db.creatorProfile.rows[0].status).toBe('PENDING');
  });

  it('level accepts STARTING, SOME, PRO or null and rejects anything else', () => {
    const ok = (level: unknown) => CreatorProfileValidation.update.safeParse({ body: { level } }).success;
    expect(['STARTING', 'SOME', 'PRO', null].every(ok)).toBe(true);
    expect(ok('EXPERT')).toBe(false);
  });
});

describe('submit', () => {
  it('422 CREATOR_NOT_READY listing the missing keys; status stays DRAFT', async () => {
    await seedCreator({ photo: false, items: 2, payout: false });
    const err: any = await CreatorProfileService.submit(USER).catch((e) => e);
    expect(err.statusCode).toBe(422);
    expect(err.code).toBe('CREATOR_NOT_READY');
    expect(err.data.missing).toEqual(['photo', 'portfolio']);
    expect(err.data.readiness).toEqual({ photo: false, bio: true, portfolioCount: 2, portfolioMin: 3, id: true, payout: false, ready: false });
    expect(err.message).toContain('photo, portfolio');
    expect(h.db.creatorProfile.rows[0].status).toBe('DRAFT');
  });

  it('ID and payouts are not needed to submit or to be approved, only for the full checklist (ADR-0025)', async () => {
    await seedCreator({ id: false, payout: false });
    expect((await CreatorSetupService.getChecklist(USER)).done).toBe(false);
    expect((await CreatorProfileService.submit(USER)).status).toBe('PENDING');
    await AdminService.decideVerification('admin-1', CP, 'APPROVE');
    expect(h.db.creatorProfile.rows[0]).toMatchObject({ status: 'APPROVED', idStatus: 'NONE', payoutReady: false });
  });

  it('a name and a city are needed too', async () => {
    await seedCreator();
    Object.assign(h.db.creatorProfile.rows[0], { displayName: ' ', city: null });
    const err: any = await CreatorProfileService.submit(USER).catch((e) => e);
    expect(err.data.missing).toEqual(['name', 'location']);
  });

  it('no saved position blocks submit and leaves the profile item open', async () => {
    await seedCreator({ position: false });
    const err: any = await CreatorProfileService.submit(USER).catch((e) => e);
    expect(err.statusCode).toBe(422);
    expect(err.code).toBe('CREATOR_NOT_READY');
    expect(err.data.missing).toEqual(['location']);
    expect(h.db.creatorProfile.rows[0].status).toBe('DRAFT');
    const c = await CreatorSetupService.getChecklist(USER);
    expect(c.items.find((i) => i.key === 'profile')?.done).toBe(false);
    expect(c.done).toBe(false);
  });

  it('ready creator moves to PENDING', async () => {
    await seedCreator();
    expect((await CreatorProfileService.submit(USER)).status).toBe('PENDING');
    expect(h.db.creatorProfile.rows[0].status).toBe('PENDING');
  });
});

describe('admin approve and queue', () => {
  it('a bio is optional for submit and approve', async () => {
    await seedCreator({ bio: '' });
    expect((await CreatorSetupService.getChecklist(USER)).done).toBe(true);
    await CreatorProfileService.submit(USER);
    await AdminService.decideVerification('admin-1', CP, 'APPROVE');
    expect(h.db.creatorProfile.rows[0].status).toBe('APPROVED');
  });

  it('approve refuses with 422 CREATOR_NOT_READY and writes nothing', async () => {
    await seedCreator({ status: 'PENDING', photo: false });
    const err: any = await AdminService.decideVerification('admin-1', CP, 'APPROVE').catch((e) => e);
    expect(err.statusCode).toBe(422);
    expect(err.code).toBe('CREATOR_NOT_READY');
    expect(err.data.missing).toEqual(['photo']);
    expect(h.db.creatorProfile.rows[0].status).toBe('PENDING');
    expect(h.db.auditLog.rows).toHaveLength(0);
  });

  it('approve works when ready; reject never needs readiness', async () => {
    await seedCreator({ status: 'PENDING' });
    await AdminService.decideVerification('admin-1', CP, 'APPROVE');
    expect(h.db.creatorProfile.rows[0].status).toBe('APPROVED');
    h.db.creatorProfile.rows[0].status = 'PENDING';
    h.db.user.rows[0].avatarUrl = null;
    await AdminService.decideVerification('admin-1', CP, 'REJECT', 'More work');
    expect(h.db.creatorProfile.rows[0].status).toBe('REJECTED');
  });

  it('approve does not ask for a position: creators already in review are not stuck', async () => {
    await seedCreator({ status: 'PENDING', position: false });
    await AdminService.decideVerification('admin-1', CP, 'APPROVE');
    expect(h.db.creatorProfile.rows[0].status).toBe('APPROVED');
  });

  it('queue rows carry readiness', async () => {
    await seedCreator({ status: 'PENDING', items: 1, photo: false });
    const { rows } = await AdminService.listVerifications({ skip: 0, limit: 20, page: 1 } as any);
    expect(rows[0].readiness).toEqual({ photo: false, bio: true, portfolioCount: 1, portfolioMin: 3, id: true, payout: true, ready: false });
    expect(rows[0].genres).toEqual([]);
  });
});
