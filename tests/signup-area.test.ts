import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed, table } from './booking/fakes';

// ADR-0024: sign-up opens city by city. ADR-0025: creators with a code are approved on submit, from any city.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, notify: vi.fn(), sendEmail: vi.fn(), refreshTrusted: vi.fn(), joined: vi.fn() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: h.notify }));
vi.mock('../src/lib/email', () => ({ sendEmail: h.sendEmail }));
vi.mock('../src/modules/Trusted/trusted.service', async (orig) => ({ ...(await orig<object>()), refreshTrusted: h.refreshTrusted }));
vi.mock('../src/modules/Discovery/discovery.emptyState', async (orig) => ({ ...(await orig<object>()), notifyCreatorJoined: h.joined }));
vi.mock('../src/modules/SignupArea/signupArea.constant', async (orig) => ({ ...(await orig<object>()), WAITLIST_PACE_MS: 0 }));

import app from '../src/app';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { haversineMi } from '../src/lib/geo';
import { requestBooking } from '../src/modules/Booking/booking.service';
import { CreatorProfileService } from '../src/modules/CreatorProfile/creatorProfile.service';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';
import { AdminService } from '../src/modules/Admin/admin.service';
import { countPlaces, inArea, waitsFor } from '../src/modules/SignupArea/signupArea.rules';
import { getArea } from '../src/modules/SignupArea/signupArea.service';

const MIAMI = { id: 'miami', name: 'Miami', country: 'US', active: true, lat: 25.76, lng: -80.19, signupOpen: true, signupRadiusMi: 50 };
const AUSTIN = { id: 'austin', name: 'Austin, TX', country: 'US', active: true, lat: 30.27, lng: -97.74, signupOpen: false, signupRadiusMi: 50 };
const NEAR = { lat: 26.12, lng: -80.14 }; // Fort Lauderdale
const FAR = { lat: 30.3, lng: -97.7 };
const NOWHERE = { lat: null, lng: null, homeCity: null };

const call = (id: string, method: 'get' | 'post' | 'patch', path: string, body: object = {}) => {
  const r = request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${jwt.sign({ id, mfa: 1000 }, 'test-secret')}`);
  return method === 'get' ? r : r.send(body);
};
const admin = (method: 'get' | 'post' | 'patch', path: string, body: object = {}) => call('staff', method, path, body);
const setLimit = async (value?: unknown) => {
  await h.db.businessRule.deleteMany({ where: { key: 'SIGNUP_AREA_LIMIT' } });
  if (value !== undefined) await h.db.businessRule.create({ data: { key: 'SIGNUP_AREA_LIMIT', value } });
  clearBusinessRuleCache();
};
const addUser = (id: string, extra: object = {}) =>
  h.db.user.create({ data: { id, email: `${id}@x.test`, handle: `h_${id}`, role: 'CLIENT', signupAreaAt: null, deletedAt: null, suspendedAt: null, ...NOWHERE, ...extra } });
const userRow = (id: string) => h.db.user.rows.find((u: any) => u.id === id);
const waiters = () => h.db.signupWaitlist.rows;
const wait = (userId: string, extra: object = {}) => h.db.signupWaitlist.create({ data: { userId, place: null, notifiedAt: null, ...extra } });
const audits = (action: string) => h.db.auditLog.rows.filter((a: any) => a.action === action);
const codeOf = (p: Promise<unknown>) => p.then(() => 'none', (e: any) => `${e.statusCode}:${e.code ?? ''}`);

beforeEach(async () => {
  vi.clearAllMocks();
  h.notify.mockResolvedValue(null);
  h.sendEmail.mockResolvedValue(true);
  h.refreshTrusted.mockResolvedValue(false);
  h.joined.mockResolvedValue(0);
  const db: any = makeDb();
  h.db = db;
  for (const t of ['city', 'adminUser', 'subscription', 'creatorAccessRedemption', 'creatorAccessRequest', 'portfolioItem', 'violation']) db[t] = table(t);
  db.creatorGenre = { count: async () => 1 };
  db.$queryRaw = vi.fn(async () => []);
  db.$executeRaw = vi.fn(async () => 1);
  const list: any = table('signupWaitlist', () => ({ place: null, notifiedAt: null }), { user: (w) => db.user.rows.filter((u: any) => u.id === w.userId) });
  const find = list.findMany;
  list.findMany = async (q: any) => (await find(q)).map((w: any) => ({ ...w, user: { ...userRow(w.userId) } }));
  list.upsert = async ({ where, create, update }: any) =>
    list.rows.some((r: any) => r.userId === where.userId) ? list.update({ where, data: update }) : list.create({ data: create });
  db.signupWaitlist = list;
  const findCreator = db.creatorProfile.findUnique;
  db.creatorProfile.findUnique = async (q: any) => {
    const r = await findCreator(q);
    return r && { ...r, _count: { portfolio: db.portfolioItem.rows.filter((p: any) => p.creatorId === r.id).length } };
  };
  await db.city.create({ data: { ...MIAMI } });
  await db.city.create({ data: { ...AUSTIN } });
  await addUser('staff', { role: 'ADMIN' });
  await db.adminUser.create({ data: { id: 'a1', email: 'staff@x.test', role: 'ADMIN', removedAt: null, totpEnabledAt: new Date(1000) } });
  await setLimit(true);
});

describe('area rules', () => {
  const at = (p: object) => ({ ...NOWHERE, ...p });

  it('inside and outside the radius, and exactly on the edge', () => {
    expect(inArea(at(NEAR), MIAMI)).toBe(true);
    expect(inArea(at(FAR), MIAMI)).toBe(false);
    const edge = haversineMi(NEAR.lat, NEAR.lng, MIAMI.lat, MIAMI.lng);
    expect(inArea(at(NEAR), { ...MIAMI, signupRadiusMi: edge })).toBe(true);
    expect(inArea(at(NEAR), { ...MIAMI, signupRadiusMi: edge - 0.01 })).toBe(false);
  });

  it('the city name counts only without a saved point', () => {
    expect(inArea(at({ homeCity: ' miami, FL' }), MIAMI)).toBe(true);
    expect(inArea(at({ homeCity: 'Miami Beach' }), MIAMI)).toBe(false);
    expect(inArea(at({ homeCity: ' , FL' }), { ...MIAMI, name: '' })).toBe(false);
    expect(inArea(at({ ...FAR, homeCity: 'Miami' }), MIAMI)).toBe(false);
  });

  it('a picked place that we know wins over the saved point; otherwise the point decides; no coordinates means nobody', () => {
    const DADE = { ...MIAMI, label: 'Miami-Dade' };
    const w = (user: object, place: string | null) => ({ userId: 'x', place, user: at(user) });
    const cities = (user: object, place: string | null) => [DADE, AUSTIN].filter((c) => waitsFor(w(user, place), c, [DADE, AUSTIN])).map((c) => c.id);
    expect(cities({}, 'austin')).toEqual(['austin']);
    expect(cities(NEAR, ' AUSTIN, TX')).toEqual(['austin']);
    expect(cities(FAR, 'miami-dade')).toEqual(['miami']);
    expect(cities(FAR, 'Miami, FL')).toEqual(['miami']);
    expect(cities({ homeCity: 'Austin' }, 'Miami')).toEqual(['miami']);
    expect(cities(FAR, 'Narnia')).toEqual(['austin']);
    expect(cities(FAR, null)).toEqual(['austin']);
    expect(cities({ homeCity: 'Austin' }, null)).toEqual(['austin']);
    expect(waitsFor(w({ homeCity: 'Austin' }, 'Austin'), { ...AUSTIN, lat: null }, [AUSTIN])).toBe(false);
    // A city that is being added is not in the list yet.
    expect(waitsFor(w(FAR, 'Miami-Dade'), DADE, [])).toBe(true);
  });

  it('places are grouped without case, most first', () => {
    const w = (place: string | null) => ({ userId: 'x', place, user: at({}) });
    expect(countPlaces([w('Austin'), w(null), w('austin ')], 50)).toEqual([{ place: 'Austin', count: 2 }, { place: 'Unknown', count: 1 }]);
    expect(countPlaces([w('Austin'), w('Boston')], 1)).toHaveLength(1);
  });
});

describe('getArea', () => {
  it.each([['off', false], ['missing', undefined], ['odd', 'yes'], ['a number', 1]])('no limit when the rule is %s', async (_n, value) => {
    await setLimit(value);
    expect(await getArea('nobody')).toEqual({ limited: false, allowed: true, needsPlace: false, waiting: false, openAreas: [], creator: false });
  });

  it('inside: stamped once, taken off the list, and stays in after moving', async () => {
    await addUser('in', NEAR);
    await wait('in');
    expect(await getArea('in')).toEqual({ limited: true, allowed: true, needsPlace: false, waiting: false, openAreas: ['Miami'], creator: false });
    const stamp = userRow('in').signupAreaAt;
    expect(stamp).toBeInstanceOf(Date);
    expect(waiters()).toHaveLength(0);
    Object.assign(userRow('in'), FAR);
    expect((await getArea('in')).allowed).toBe(true);
    expect(userRow('in').signupAreaAt).toEqual(stamp);
  });

  it('outside is refused; without any place needsPlace is set; staff always pass', async () => {
    await addUser('out', FAR);
    await addUser('blank');
    expect(await getArea('out')).toMatchObject({ allowed: false, needsPlace: false, waiting: false, openAreas: ['Miami'] });
    expect(userRow('out').signupAreaAt).toBeNull();
    expect(await getArea('blank')).toMatchObject({ allowed: false, needsPlace: true });
    expect((await getArea('staff')).allowed).toBe(true);
  });

  it('GET /auth/me and PATCH /me carry the area', async () => {
    await addUser('out', FAR);
    const me = (await call('out', 'get', '/auth/me').expect(200)).body.data;
    expect(me.onboarding).toMatchObject({ needsArea: true, needsHandle: false });
    expect(me.signupArea).toMatchObject({ limited: true, allowed: false });
    const saved = (await call('out', 'patch', '/me', NEAR).expect(200)).body.data;
    expect(saved.signupArea).toMatchObject({ allowed: true });
    expect((await call('out', 'get', '/auth/me')).body.data.onboarding.needsArea).toBe(false);
  });
});

describe('POST /signup-area/waitlist', () => {
  it('needs a login', async () => {
    await request(app).post('/api/v1/signup-area/waitlist').send({}).expect(401);
  });

  it('is idempotent and keeps the place', async () => {
    await addUser('w1', FAR);
    const r = await call('w1', 'post', '/signup-area/waitlist', { place: ' Austin ' }).expect(200);
    expect(r.body.data).toEqual({ limited: true, allowed: false, needsPlace: false, waiting: true, openAreas: ['Miami'], creator: false });
    await call('w1', 'post', '/signup-area/waitlist').expect(200);
    expect(waiters()).toHaveLength(1);
    expect(waiters()[0]).toMatchObject({ userId: 'w1', place: 'Austin', notifiedAt: null });
    expect((await getArea('w1')).waiting).toBe(true);
    await call('w1', 'post', '/signup-area/waitlist', { place: 'x'.repeat(81) }).expect(400);
  });

  it('makes no row for someone who is allowed now', async () => {
    await addUser('w2', NEAR);
    expect((await call('w2', 'post', '/signup-area/waitlist').expect(200)).body.data).toMatchObject({ allowed: true, waiting: false });
    expect(waiters()).toHaveLength(0);
  });

  it('is rate limited per user', async () => {
    await addUser('w3', FAR);
    await addUser('w4', FAR);
    for (let i = 0; i < 10; i++) await call('w3', 'post', '/signup-area/waitlist').expect(200);
    await call('w3', 'post', '/signup-area/waitlist').expect(429);
    await call('w4', 'post', '/signup-area/waitlist').expect(200);
  });
});

describe('POST /signup-area/check', () => {
  const check = (id: string, body: object = { lat: MIAMI.lat, lng: MIAMI.lng }) => call(id, 'post', '/signup-area/check', body);

  it('needs a login and a real point', async () => {
    await request(app).post('/api/v1/signup-area/check').send(FAR).expect(401);
    await addUser('c0', FAR);
    for (const body of [{}, { lat: 91, lng: 0 }, { lat: 0, lng: 181 }, { lat: '25.7', lng: -80 }]) await check('c0', body).expect(400);
    expect(userRow('c0').signupAreaAt).toBeNull();
  });

  it('a creator from elsewhere may book in an open city, and stays a creator from elsewhere', async () => {
    await addUser('c1', { ...FAR, homeCity: 'Austin' });
    await h.db.creatorProfile.create({ data: { id: 'cp1', userId: 'c1', city: 'Austin', status: 'APPROVED', marketOpen: false } });
    await wait('c1');
    const profile = { ...h.db.creatorProfile.rows[0] };
    expect((await check('c1').expect(200)).body.data).toEqual({ limited: true, allowed: true, needsPlace: false, waiting: false, openAreas: ['Miami'], creator: true });
    expect(userRow('c1')).toMatchObject({ ...FAR, homeCity: 'Austin', signupAreaAt: expect.any(Date) });
    expect(h.db.creatorProfile.rows[0]).toEqual(profile);
    expect(h.db.$queryRaw).not.toHaveBeenCalled();
    expect(waiters()).toHaveLength(0);
    expect((await getArea('c1')).allowed).toBe(true);
  });

  it('outside, or in a closed city: not allowed, and nothing is written', async () => {
    await addUser('c2');
    for (const p of [FAR, { lat: 0, lng: 0 }]) expect((await check('c2', p).expect(200)).body.data).toMatchObject({ allowed: false, needsPlace: false });
    expect(userRow('c2')).toMatchObject({ ...NOWHERE, signupAreaAt: null });
  });

  it('is rate limited per user', async () => {
    await addUser('c3');
    await addUser('c4');
    for (let i = 0; i < 10; i++) await check('c3', FAR).expect(200);
    await check('c3').expect(429);
    await check('c4', FAR).expect(200);
    await call('c3', 'post', '/signup-area/waitlist').expect(200);
  });
});

describe('submit', () => {
  const USER = 'maker';
  const creator = () => h.db.creatorProfile.rows[0];
  const submit = () => CreatorProfileService.submit(USER);
  const ready = async (kind: string | null, o: { user?: object; profile?: object; items?: number } = {}) => {
    await addUser(USER, { avatarUrl: 'https://cdn.test/me.jpg', idStatus: 'VERIFIED', blueCheck: true, ...NEAR, ...o.user });
    await h.db.creatorProfile.create({
      data: { id: 'cp', userId: USER, displayName: 'Ana', skills: ['Photo'], city: 'Miami', bio: 'Hi', status: 'DRAFT', idStatus: 'VERIFIED', payoutReady: true, featured: false, declinedAt: null, ...o.profile },
    });
    for (let i = 0; i < (o.items ?? 3); i++) await h.db.portfolioItem.create({ data: { creatorId: 'cp' } });
    if (kind) await h.db.creatorAccessRedemption.create({ data: { userId: USER, code: { kind } } });
  };
  const autoApprove = async (value: boolean) => {
    await h.db.businessRule.create({ data: { key: 'CREATOR_AUTO_APPROVE', value } });
    clearBusinessRuleCache();
  };
  const welcomed = () => h.notify.mock.calls.filter((c) => c[1] === 'access.creator_approved');

  it('an agency creator is approved at once, with everything an approval does', async () => {
    await ready('AGENCY');
    expect((await submit()).status).toBe('APPROVED');
    expect(creator()).toMatchObject({ status: 'APPROVED', featured: true });
    expect(creator().featuredAt).toBeInstanceOf(Date);
    expect(audits('CREATOR_AUTO_APPROVED')).toMatchObject([{ adminId: null, target: 'creator:cp', meta: { userId: USER, reason: 'AGENCY', featured: true } }]);
    expect(h.refreshTrusted).toHaveBeenCalledWith('cp');
    expect(h.joined).toHaveBeenCalledWith(USER);
    expect(h.db.creatorReferralCode.rows).toHaveLength(1);
    expect(welcomed()).toHaveLength(1);
  });

  it('a failing referral code does not undo the approval', async () => {
    await ready('AGENCY');
    h.db.creatorReferralCode.create = async () => { throw new Error('down'); };
    expect((await submit()).status).toBe('APPROVED');
  });

  it('a personal code skips the review too, but does not make the creator Featured', async () => {
    await ready('PERSONAL');
    expect((await submit()).status).toBe('APPROVED');
    expect(creator()).toMatchObject({ status: 'APPROVED', featured: false });
    expect(audits('CREATOR_AUTO_APPROVED')).toMatchObject([{ meta: { reason: 'PERSONAL', featured: false } }]);
  });

  it('CREATOR_AUTO_APPROVE on: a creator without a code is approved, not Featured; one who was declined is not', async () => {
    await autoApprove(true);
    await ready(null);
    expect((await submit()).status).toBe('APPROVED');
    expect(creator().featured).toBe(false);
    expect(audits('CREATOR_AUTO_APPROVED')).toMatchObject([{ meta: { reason: 'RULE' } }]);
    Object.assign(creator(), { status: 'DRAFT', declinedAt: new Date(0) });
    expect((await submit()).status).toBe('PENDING');
  });

  it.each([['off', false], ['missing', undefined]])('without a code it waits for an admin while the rule is %s', async (_n, value) => {
    if (value !== undefined) await autoApprove(value);
    await ready(null);
    expect((await submit()).status).toBe('PENDING');
    expect(creator()).toMatchObject({ status: 'PENDING', featured: false });
    expect(h.db.auditLog.rows).toHaveLength(0);
    expect(welcomed()).toHaveLength(0);
  });

  it.each([
    ['declined before', { status: 'REJECTED', declinedAt: new Date(Date.now() - 400 * 86_400_000) }],
    ['left before', { status: 'LEFT', leftAt: new Date() }],
    ['was asked for more', { declineReason: 'More photos please' }],
  ])('a creator with a code who %s goes to review, also with the rule on', async (_n, profile) => {
    await h.db.businessRule.create({ data: { key: 'CREATOR_REAPPLY_DAYS', value: 30 } });
    await autoApprove(true);
    await ready('AGENCY', { profile });
    expect((await submit()).status).toBe('PENDING');
  });

  it('an agency creator who is not ready, or suspended, is refused', async () => {
    await ready('AGENCY', { items: 0 });
    expect(await codeOf(submit())).toBe('422:CREATOR_NOT_READY');
    expect(creator().status).toBe('DRAFT');
    creator().status = 'SUSPENDED';
    expect(await codeOf(submit())).toBe('403:');
    expect(creator().status).toBe('SUSPENDED');
  });

  it('a double tap approves once', async () => {
    await ready('AGENCY');
    const out = await Promise.allSettled([submit(), submit()]);
    expect(out.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((out.find((r) => r.status === 'rejected') as any).reason.statusCode).toBe(409);
    expect(audits('CREATOR_AUTO_APPROVED')).toHaveLength(1);
    expect(welcomed()).toHaveLength(1);
  });

  it.each([['AGENCY', 'APPROVED'], [null, 'PENDING']])('from a closed city (code %s) the submit works, and gives no access as a client', async (kind, status) => {
    await ready(kind, { user: FAR, profile: { idStatus: 'NONE', payoutReady: false, marketOpen: false } });
    Object.assign(userRow(USER), { idStatus: 'NONE', blueCheck: false });
    expect((await submit()).status).toBe(status);
    expect(await getArea(USER)).toMatchObject({ allowed: false, creator: true });
    expect(userRow(USER).signupAreaAt).toBeNull();
    const provider = makeProvider();
    setPaymentProvider(provider);
    await seed(h.db);
    const asClient = requestBooking(USER, { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true } as any);
    expect(await codeOf(asClient)).toBe('403:SIGNUP_AREA_CLOSED');
    expect(provider.calls).toHaveLength(0);
  });
});

describe('booking', () => {
  const book = () => requestBooking('client-1', { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true } as any);

  it('a client outside gets 403 before any payment; an existing user can book', async () => {
    const provider = makeProvider();
    setPaymentProvider(provider);
    await seed(h.db);
    expect(await codeOf(book())).toBe('403:SIGNUP_AREA_CLOSED');
    expect(provider.calls).toHaveLength(0);
    expect(h.db.booking.rows).toHaveLength(0);
    userRow('client-1').signupAreaAt = new Date();
    expect((await book()).booking.status).toBe('REQUESTED');
  });
});

describe('admin', () => {
  it.each([['get', '/admin/signup-area'], ['post', '/admin/cities/miami/notify-waitlist'], ['patch', '/admin/cities/miami'], ['get', '/admin/cities']] as const)(
    '%s %s is ADMIN only', async (method, path) => {
      await addUser('plain', NEAR);
      await call('plain', method, path).expect(403);
      h.db.adminUser.rows[0].role = 'SUPPORT';
      await admin(method, path).expect(403);
    });

  it('a city opens only with coordinates and a radius of 5 to 500', async () => {
    await admin('post', '/admin/cities', { name: 'Tampa', country: 'US', signupOpen: true }).expect(400);
    await admin('post', '/admin/cities', { name: 'Tampa', country: 'US', signupOpen: true, lat: 27.95, lng: -82.46, signupRadiusMi: 30 }).expect(201);
    await h.db.city.create({ data: { id: 'bare', name: 'Bare', lat: null, lng: null, signupOpen: false } });
    await admin('patch', '/admin/cities/bare', { signupOpen: true }).expect(400);
    await admin('patch', '/admin/cities/bare', { signupOpen: true, lat: 1 }).expect(400);
    await admin('patch', '/admin/cities/none', { signupOpen: true }).expect(404);
    await admin('patch', '/admin/cities/austin', { signupRadiusMi: 4 }).expect(400);
    await admin('patch', '/admin/cities/austin', { signupRadiusMi: 501 }).expect(400);
    const r = await admin('patch', '/admin/cities/austin', { signupOpen: true, signupRadiusMi: 80 }).expect(200);
    expect(r.body.data).toMatchObject({ signupOpen: true, signupRadiusMi: 80, active: true });
  });

  it('counts who waits, per city and per place', async () => {
    await addUser('p1', FAR);
    await addUser('p2', { homeCity: 'Austin' });
    await addUser('p3', FAR);
    await addUser('p4', { ...FAR, suspendedAt: new Date() });
    await wait('p1', { place: 'Austin' });
    await wait('p2');
    await wait('p3', { notifiedAt: new Date() });
    await wait('p4');
    const cities = (await admin('get', '/admin/cities').expect(200)).body.data;
    expect(cities.map((c: any) => [c.id, c.waiting])).toEqual([['miami', 0], ['austin', 2]]);
    expect((await admin('get', '/admin/signup-area').expect(200)).body.data).toEqual({ limited: true, waiting: 2, places: [{ place: 'Austin', count: 2 }] });
  });

  describe('notify-waitlist', () => {
    const PATH = '/admin/cities/austin/notify-waitlist';
    const mailed = () => h.sendEmail.mock.calls.map((c) => c[0].to).sort();
    const open = () => Object.assign(h.db.city.rows[1], { signupOpen: true });
    /** The queue runs in the background: wait until it has been quiet for a moment. */
    const quiet = () => new Promise((r) => setTimeout(r, 60));

    beforeEach(async () => {
      await addUser('p1', FAR);
      await addUser('p2', { homeCity: 'austin' });
      await addUser('p3', NEAR);
      for (const id of ['p1', 'p2', 'p3']) await wait(id);
    });

    it('409 for a closed city, 404 for an unknown one', async () => {
      await admin('post', PATH).expect(409);
      await admin('post', '/admin/cities/none/notify-waitlist').expect(404);
      expect(h.db.auditLog.rows).toHaveLength(0);
    });

    it('answers before sending, reaches only people near the city, and a double click sends once', async () => {
      open();
      let release = () => {};
      h.sendEmail.mockImplementationOnce(() => new Promise((r) => { release = () => r(true); }));
      const [a, b] = [await admin('post', PATH).expect(200), await admin('post', PATH).expect(200)];
      expect(a.body.data).toEqual({ queued: 2, creators: 0 });
      expect(b.body.data.queued).toBeLessThanOrEqual(2);
      release();
      await quiet();
      expect(mailed()).toEqual(['p1@x.test', 'p2@x.test']);
      expect(h.notify.mock.calls.map((c) => [c[0], c[1], c[3].email])).toEqual([['p1', 'signup.area_open', false], ['p2', 'signup.area_open', false]]);
      expect(waiters().filter((w: any) => w.notifiedAt).map((w: any) => w.userId)).toEqual(['p1', 'p2']);
      expect((await admin('post', PATH)).body.data).toEqual({ queued: 0, creators: 0 });
      expect(audits('WAITLIST_NOTIFY')[0]).toMatchObject({ adminId: 'a1', target: 'city:austin', meta: { count: 2, creators: 0 } });
      expect(JSON.stringify(audits('WAITLIST_NOTIFY'))).not.toMatch(/@x\.test/);
    });

    it('a refused email stays on the list and can be tried again', async () => {
      open();
      h.sendEmail.mockRejectedValueOnce(new Error('Email send failed')).mockResolvedValueOnce(false);
      await admin('post', PATH).expect(200);
      await quiet();
      expect(waiters().every((w: any) => w.notifiedAt === null)).toBe(true);
      expect(h.notify).not.toHaveBeenCalled();
      expect((await admin('post', PATH).expect(200)).body.data).toEqual({ queued: 2, creators: 0 });
      await quiet();
      expect(waiters().filter((w: any) => w.notifiedAt)).toHaveLength(2);
      expect(h.sendEmail).toHaveBeenCalledTimes(4);
    });
  });
});

describe('switching the limit on', () => {
  it('keeps members who joined while it was off, not people still waiting or half signed up', async () => {
    await setLimit(false);
    h.db.businessRule.upsert = async ({ create }: any) => { await setLimit(create.value); return create; };
    const done = { ...FAR, acceptedTermsAt: new Date() };
    await addUser('member', done);
    await addUser('waiter', { ...done, signupWaitlist: { userId: 'waiter' } });
    await addUser('half', { ...FAR, acceptedTermsAt: null });
    await AdminService.setRule('a1', 'SIGNUP_AREA_LIMIT', true);
    expect((await getArea('member')).allowed).toBe(true);
    expect((await getArea('waiter')).allowed).toBe(false);
    expect((await getArea('half')).allowed).toBe(false);
  });

  it('saving it again while on lets nobody new in, and only true or false is accepted', async () => {
    h.db.businessRule.upsert = async ({ create }: any) => create;
    await addUser('late', { ...FAR, acceptedTermsAt: new Date() });
    await AdminService.setRule('a1', 'SIGNUP_AREA_LIMIT', true);
    expect(userRow('late').signupAreaAt).toBeNull();
    expect(await codeOf(AdminService.setRule('a1', 'SIGNUP_AREA_LIMIT', 'yes'))).toMatch(/^400/);
  });
});
