import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

// ADR-0025, admin side: counts per market, messages when a city opens, the waiting list and its export.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, notify: vi.fn(), sendEmail: vi.fn(), recalc: vi.fn(), warn: vi.fn() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: h.notify }));
vi.mock('../src/lib/email', () => ({ sendEmail: h.sendEmail }));
vi.mock('../src/modules/SignupArea/market.service', async (orig) => ({ ...(await orig<object>()), recalcMarkets: h.recalc }));
vi.mock('../src/modules/SignupArea/signupArea.constant', async (orig) => ({ ...(await orig<object>()), WAITLIST_PACE_MS: 0 }));

import app from '../src/app';
import { BUSINESS_RULE_DEFAULTS } from '../src/lib/businessRuleKeys';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { logger } from '../src/lib/logger';
import { csvCell } from '../src/modules/SignupArea/market.admin';

const AUSTIN = { id: 'austin', name: 'Austin', label: 'Greater Austin', region: 'TX', country: 'US', active: true, lat: 30.27, lng: -97.74, signupOpen: false, signupRadiusMi: 50 };
const BOSTON = { id: 'boston', name: 'Boston', label: null, region: null, country: 'US', active: true, lat: 42.36, lng: -71.06, signupOpen: true, signupRadiusMi: 25 };
const IN = { lat: 30.3, lng: -97.7 };
const OUT = { lat: 40.71, lng: -74 };

const call = (method: 'get' | 'post' | 'patch' | 'put', path: string, body: object = {}, id = 'staff') => {
  const r = request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${jwt.sign({ id, mfa: 1000 }, 'test-secret')}`);
  return method === 'get' ? r : r.send(body);
};
const flip = (signupOpen: boolean, extra: object = {}) => call('patch', '/admin/cities/austin', { signupOpen, ...extra }).expect(200);
const userRow = (id: string) => h.db.user.rows.find((u: any) => u.id === id);
const addUser = (id: string, extra: object = {}) =>
  h.db.user.create({ data: { id, email: `${id}@x.test`, role: 'CLIENT', deletedAt: null, suspendedAt: null, lat: null, lng: null, homeCity: null, ...extra } });
const waiter = async (id: string, user: object = IN, row: object = {}) => {
  await addUser(id, user);
  await h.db.signupWaitlist.create({ data: { userId: id, place: null, notifiedAt: null, ...row } });
};
const creator = async (id: string, profile: object = {}, user: object = IN) => {
  await addUser(id, user);
  await h.db.creatorProfile.create({ data: { id: `cp-${id}`, userId: id, status: 'APPROVED', city: null, idStatus: 'NONE', payoutReady: false, notifyOnOpen: true, openToldAt: null, ...profile } });
};
const profileRow = (id: string) => h.db.creatorProfile.rows.find((c: any) => c.userId === id);
const waitRow = (id: string) => h.db.signupWaitlist.rows.find((w: any) => w.userId === id);
const mailed = () => h.sendEmail.mock.calls.map((c) => c[0].to.split('@')[0]).sort();
const audits = (action: string) => h.db.auditLog.rows.filter((a: any) => a.action === action);
/** The queue runs in the background: wait until it is done. */
const quiet = () => new Promise((r) => setTimeout(r, 60));

beforeEach(async () => {
  await quiet();
  vi.clearAllMocks();
  h.notify.mockResolvedValue(null);
  h.sendEmail.mockReset().mockResolvedValue(true);
  h.recalc.mockResolvedValue(0);
  const db: any = makeDb();
  h.db = db;
  const ofUser = { user: (r: any) => db.user.rows.filter((u: any) => u.id === r.userId) };
  for (const t of ['city', 'adminUser']) db[t] = table(t);
  for (const t of ['signupWaitlist', 'creatorProfile']) {
    const tb: any = table(t, () => ({}), ofUser);
    const find = tb.findMany;
    tb.findMany = async (q: any) => (await find(q)).map((r: any) => ({ ...r, user: { ...userRow(r.userId) } }));
    db[t] = tb;
  }
  db.$queryRaw = vi.fn(async () => []);
  db.businessRule.upsert = async ({ create }: any) => db.businessRule.create({ data: create });
  await db.city.create({ data: { ...AUSTIN } });
  await db.city.create({ data: { ...BOSTON } });
  await addUser('staff', { role: 'ADMIN' });
  await db.adminUser.create({ data: { id: 'a1', email: 'staff@x.test', role: 'ADMIN', removedAt: null, totpEnabledAt: new Date(1000) } });
  clearBusinessRuleCache();
});

describe('access', () => {
  it.each([
    ['get', '/admin/cities'], ['post', '/admin/cities'], ['patch', '/admin/cities/austin'],
    ['get', '/admin/signup-area/waiting'], ['get', '/admin/signup-area/waiting.csv'],
  ] as const)('%s %s is ADMIN only', async (method, path) => {
    await waiter('secret');
    await addUser('plain');
    await request(app)[method](`/api/v1${path}`).expect(401);
    await call(method, path, {}, 'plain').expect(403);
    for (const role of ['SUPPORT', 'DEVELOPER']) {
      h.db.adminUser.rows[0].role = role;
      const r = await call(method, path).expect(403);
      expect(r.text).not.toContain('secret@');
    }
    expect(audits('WAITLIST_EXPORT')).toHaveLength(0);
  });
});

describe('cities', () => {
  it('counts creators by distance, and exactly those who will be messaged', async () => {
    const told = { openToldAt: new Date() };
    const done = { idStatus: 'VERIFIED', payoutReady: true };
    await creator('noid', { ...told, payoutReady: true });
    await creator('nopay', { ...told, idStatus: 'VERIFIED' });
    await creator('nottold', done);
    await creator('done', { ...done, ...told });
    await creator('quietone', { notifyOnOpen: false });
    await creator('byname', { ...done, ...told, city: 'austin, TX' }, {});
    await creator('review', { status: 'PENDING' });
    await creator('draft', { status: 'DRAFT' });
    await creator('far', { city: 'Austin' }, OUT);
    await creator('gone', {}, { ...IN, deletedAt: new Date() });
    await creator('held', {}, { ...IN, suspendedAt: new Date() });
    await waiter('w1');
    const rows = (await call('get', '/admin/cities').expect(200)).body.data;
    expect(rows[0]).toMatchObject({ id: 'austin', label: 'Greater Austin', region: 'TX', approvedCreators: 6, creatorsInReview: 1, creatorsToAsk: 1, waiting: 1 });
    expect(rows[1]).toMatchObject({ id: 'boston', approvedCreators: 0, creatorsInReview: 0, creatorsToAsk: 0, waiting: 0 });
    expect((await flip(true)).body.data.queued).toEqual({ clients: 1, creators: rows[0].creatorsToAsk });
    await quiet();
    expect(mailed()).toEqual(['nottold', 'w1']);
  });

  it('saves label and region, clears them, refuses long ones, and recalculates the markets', async () => {
    const r = await call('patch', '/admin/cities/austin', { label: ' ATX ', region: '' }).expect(200);
    expect(r.body.data).toMatchObject({ label: 'ATX', region: null, queued: { clients: 0, creators: 0 } });
    await call('patch', '/admin/cities/austin', { label: 'x'.repeat(81) }).expect(400);
    await call('patch', '/admin/cities/none', { label: 'x' }).expect(404);
    expect(h.recalc).toHaveBeenCalledTimes(1);
    expect(h.db.city.rows[0].label).toBe('ATX');
    await call('patch', '/admin/cities/austin', { lat: 30.2 }).expect(200);
    expect(h.db.city.rows[0].label).toBe('ATX');
  });
});

describe('opening a city', () => {
  it('tells waiting clients and approved creators near it once, and never the others', async () => {
    await waiter('client');
    await waiter('faraway', OUT);
    await waiter('before', IN, { notifiedAt: new Date() });
    await waiter('heldclient', { ...IN, suspendedAt: new Date() });
    await creator('maker');
    await creator('ready', { idStatus: 'VERIFIED', payoutReady: true });
    await creator('optout', { notifyOnOpen: false });
    await creator('review', { status: 'PENDING' });
    await creator('gone', {}, { ...IN, deletedAt: new Date() });
    await creator('makerfar', {}, OUT);

    const r = await flip(true);
    expect(r.body.data).toMatchObject({ id: 'austin', signupOpen: true, queued: { clients: 1, creators: 2 } });
    await quiet();
    expect(mailed()).toEqual(['client', 'maker', 'ready']);
    const mail = (id: string) => h.sendEmail.mock.calls.find((c) => c[0].to === `${id}@x.test`)![0];
    expect(mail('client').subject).toBe('Makora is open in Greater Austin');
    expect(mail('maker').text).toContain('ID check and payout setup');
    expect(mail('ready').text).not.toContain('payout setup');
    expect(h.notify.mock.calls.map((c) => [c[0], c[1], c[3].email]).sort()).toEqual([
      ['client', 'signup.area_open', false], ['maker', 'creator.market_open', false], ['ready', 'creator.market_open', false],
    ]);
    expect(profileRow('maker').openToldAt).toBeInstanceOf(Date);
    expect(profileRow('optout').openToldAt).toBeNull();
    expect(audits('CITY_UPDATE')[0].meta).toMatchObject({ queued: { clients: 1, creators: 2 } });
    expect(JSON.stringify(h.db.auditLog.rows)).not.toContain('@x.test');

    // Saving again while On, and Off then On, mail nobody twice.
    expect((await flip(true)).body.data.queued).toEqual({ clients: 0, creators: 0 });
    expect((await flip(false)).body.data.queued).toEqual({ clients: 0, creators: 0 });
    await creator('newcomer');
    expect((await flip(true)).body.data.queued).toEqual({ clients: 0, creators: 1 });
    await quiet();
    expect(mailed()).toEqual(['client', 'maker', 'newcomer', 'ready']);
    expect(h.recalc).toHaveBeenCalledTimes(4);
  });

  it('two clicks at once mail once', async () => {
    await waiter('client');
    await creator('maker');
    await Promise.all([flip(true), flip(true), flip(true)]);
    await call('post', '/admin/cities/austin/notify-waitlist').expect(200);
    await quiet();
    expect(mailed()).toEqual(['client', 'maker']);
  });

  it('a new city that starts On does the same', async () => {
    await waiter('client', OUT);
    await creator('maker', {}, OUT);
    const r = await call('post', '/admin/cities', { name: 'New York', country: 'US', region: 'NY', signupOpen: true, lat: OUT.lat, lng: OUT.lng }).expect(201);
    expect(r.body.data).toMatchObject({ name: 'New York', region: 'NY', queued: { clients: 1, creators: 1 } });
    await quiet();
    expect(mailed()).toEqual(['client', 'maker']);
    expect(h.recalc).toHaveBeenCalledTimes(1);
  });

  it('a refused email does not stop the app notice, nor the rest; one of the two is enough', async () => {
    await creator('m1');
    await creator('m2');
    await waiter('c1');
    const warn = vi.spyOn(logger, 'warn');
    h.sendEmail.mockRejectedValueOnce(new Error('Email send failed'));
    await flip(true);
    await quiet();
    expect(mailed()).toEqual(['c1', 'm1', 'm2']);
    expect(h.notify.mock.calls.map((c) => c[0]).sort()).toEqual(['c1', 'm1', 'm2']);
    expect(profileRow('m1').openToldAt).toBeInstanceOf(Date);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('@x.test');
    await flip(false);
    expect((await flip(true)).body.data.queued).toEqual({ clients: 0, creators: 0 });
  });

  it('"Email this city" also tries creators who could not be told', async () => {
    await creator('m1');
    await creator('m2');
    await creator('review', { status: 'PENDING' });
    await waiter('c1');
    h.notify.mockRejectedValueOnce(new Error('db')).mockRejectedValueOnce(new Error('db'));
    h.sendEmail.mockResolvedValueOnce(false);
    await flip(true);
    await quiet();
    // m1: neither worked. m2: only the email did.
    expect([profileRow('m1').openToldAt, profileRow('m2').openToldAt]).toEqual([null, expect.any(Date)]);
    expect((await call('get', '/admin/cities')).body.data[0].creatorsToAsk).toBe(1);
    h.sendEmail.mockClear();
    expect((await call('post', '/admin/cities/austin/notify-waitlist').expect(200)).body.data).toEqual({ queued: 0, creators: 1 });
    await quiet();
    expect(mailed()).toEqual(['m1']);
    expect(audits('WAITLIST_NOTIFY')[0].meta).toEqual({ count: 0, creators: 1 });
    expect((await call('post', '/admin/cities/austin/notify-waitlist')).body.data).toEqual({ queued: 0, creators: 0 });
  });

  it('someone suspended after the click is not told, and stays untold', async () => {
    let release = () => {};
    h.sendEmail.mockImplementationOnce(() => new Promise((r) => { release = () => r(true); }));
    await creator('first');
    await creator('held');
    await flip(true);
    await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(1));
    userRow('held').suspendedAt = new Date();
    release();
    await quiet();
    expect(h.notify.mock.calls.map((c) => c[0])).toEqual(['first']);
    expect(profileRow('held').openToldAt).toBeNull();
  });

  it('only switching a city off settles the creators who were live in it', async () => {
    await flip(true);
    await call('patch', '/admin/cities/austin', { signupRadiusMi: 40 }).expect(200);
    await flip(false);
    await flip(false);
    expect(h.recalc.mock.calls.map((c) => c[1])).toEqual([false, false, true, false]);
  });

  it('a creator on the waiting list gets one email', async () => {
    await creator('both');
    await h.db.signupWaitlist.create({ data: { userId: 'both', place: null, notifiedAt: null } });
    expect((await flip(true)).body.data.queued).toEqual({ clients: 0, creators: 1 });
    await quiet();
    expect(mailed()).toEqual(['both']);
    expect(waitRow('both').notifiedAt).toBeInstanceOf(Date);
  });

  it('someone who opts out, or a city switched off, after the click is respected', async () => {
    let release = () => {};
    h.sendEmail.mockImplementationOnce(() => new Promise((r) => { release = () => r(true); }));
    await creator('first');
    await creator('changed');
    await creator('third');
    await waiter('client');
    await flip(true);
    await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(1));
    profileRow('changed').notifyOnOpen = false;
    release();
    await vi.waitFor(() => expect(h.sendEmail.mock.calls.length).toBeGreaterThanOrEqual(2));
    await quiet();
    expect(mailed()).toEqual(['client', 'first', 'third']);

    h.sendEmail.mockClear();
    await flip(false);
    await creator('n1');
    await creator('n2');
    h.sendEmail.mockImplementationOnce(() => new Promise((r) => { release = () => r(true); }));
    await flip(true);
    await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(1));
    await flip(false);
    release();
    await quiet();
    expect(mailed()).toEqual(['n1']);
    expect(profileRow('n2').openToldAt).toBeNull();
  });
});

describe('waiting list', () => {
  it('pages, filters by city and leaves out people already told', async () => {
    for (let i = 1; i <= 5; i++) await waiter(`w${i}`, IN, { place: i === 1 ? 'Austin' : null });
    await waiter('far', { ...OUT, homeCity: 'New York' });
    await waiter('told', IN, { notifiedAt: new Date() });
    const p1 = await call('get', '/admin/signup-area/waiting?city=austin&limit=2').expect(200);
    expect(p1.body.data.total).toBe(5);
    expect(p1.body.data.rows).toEqual([
      { userId: 'w1', place: 'Austin', email: 'w1@x.test', createdAt: expect.any(String) },
      { userId: 'w2', place: null, email: 'w2@x.test', createdAt: expect.any(String) },
    ]);
    expect(p1.body.meta).toEqual({ page: 1, limit: 2, total: 5, totalPage: 3 });
    expect(p1.headers['cache-control']).toBe('no-store');
    const p3 = await call('get', '/admin/signup-area/waiting?city=austin&limit=2&page=3').expect(200);
    expect(p3.body.data.rows.map((r: any) => r.userId)).toEqual(['w5']);
    const all = (await call('get', '/admin/signup-area/waiting').expect(200)).body.data;
    expect(all.total).toBe(6);
    expect(all.rows[5]).toMatchObject({ userId: 'far', place: 'New York' });
    await call('get', '/admin/signup-area/waiting?city=none').expect(404);
  });

  it('the picked place wins over the saved point in the count, the list, the export and the messages', async () => {
    await waiter('picked', OUT, { place: 'greater austin' });
    await waiter('elsewhere', IN, { place: 'Boston, MA' });
    await waiter('unknown', IN, { place: 'Narnia' });
    const ids = async (path: string) => (await call('get', path).expect(200)).body.data;
    expect((await ids('/admin/cities')).map((c: any) => c.waiting)).toEqual([2, 1]);
    expect((await ids('/admin/signup-area/waiting?city=austin')).rows.map((r: any) => r.userId)).toEqual(['picked', 'unknown']);
    expect((await call('get', '/admin/signup-area/waiting.csv?city=boston')).text).toContain('"elsewhere"');
    expect((await flip(true)).body.data.queued).toEqual({ clients: 2, creators: 0 });
    await quiet();
    expect(mailed()).toEqual(['picked', 'unknown']);
  });

  it('CSV: formula cells are escaped and the export is audited without addresses', async () => {
    await waiter('w1', IN, { place: '=HYPERLINK("http://x")' });
    await waiter('w2', { ...IN, email: '+w2@x.test' }, { place: 'Austin, TX' });
    await waiter('far', OUT);
    const r = await call('get', '/admin/signup-area/waiting.csv?city=austin').expect(200);
    expect(r.headers['content-type']).toContain('text/csv');
    expect(r.headers['content-disposition']).toContain('attachment');
    expect(r.headers['cache-control']).toBe('no-store');
    const lines = r.text.trim().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('userId,place,email,createdAt');
    expect(lines[1]).toContain(`"'=HYPERLINK(""http://x"")","w1@x.test"`);
    expect(lines[2]).toContain(`"Austin, TX","'+w2@x.test"`);
    expect(audits('WAITLIST_EXPORT')).toMatchObject([{ adminId: 'a1', target: 'city:austin', meta: { count: 2 } }]);
    expect(JSON.stringify(audits('WAITLIST_EXPORT'))).not.toContain('@x.test');
    await call('get', '/admin/signup-area/waiting.csv?city=none').expect(404);
    expect(audits('WAITLIST_EXPORT')).toHaveLength(1);
  });

  it.each([['=1', `"'=1"`], ['+1', `"'+1"`], ['-1', `"'-1"`], ['@a', `"'@a"`], ['  =1', `"'  =1"`], ['\t=1', `"'\t=1"`], ['a=b', '"a=b"'], ['a"b', '"a""b"'], [null, '""']])(
    'csvCell %j', (value, out) => expect(csvCell(value)).toBe(out));
});

describe('review list and rules', () => {
  it('lists only profiles waiting for a decision', async () => {
    await creator('p1', { status: 'PENDING' });
    await creator('p2', { status: 'DRAFT', idStatus: 'VERIFIED' });
    await creator('p3', { status: 'APPROVED', idStatus: 'PENDING' });
    const r = await call('get', '/admin/verifications').expect(200);
    expect(r.body.data.map((c: any) => c.id)).toEqual(['cp-p1']);
    expect(r.body.meta.total).toBe(1);
  });

  it('rows carry city, cityOpen, idStatus and samples; meta counts today\'s automatic approvals', async () => {
    await creator('p1', { status: 'PENDING', city: 'Austin', marketOpen: true, idStatus: 'NONE', portfolio: [{}, {}, {}], genres: [] });
    const add = (action: string, at: Date) => h.db.auditLog.create({ data: { action, at, target: 'x' } });
    await add('CREATOR_AUTO_APPROVED', new Date());
    await add('CREATOR_AUTO_APPROVED', new Date(Date.now() - 2 * 86_400_000));
    await add('CREATOR_APPROVE', new Date());
    const r = await call('get', '/admin/verifications').expect(200);
    expect(r.body.data[0]).toMatchObject({ city: 'Austin', cityOpen: true, idStatus: 'NONE', samples: 3 });
    expect(r.body.meta).toMatchObject({ total: 1, page: 1, autoApprovedToday: 1 });
  });

  it('CREATOR_AUTO_APPROVE is off by default and takes only true or false', async () => {
    expect(BUSINESS_RULE_DEFAULTS.CREATOR_AUTO_APPROVE.value).toBe(false);
    await call('put', '/admin/business-rules/CREATOR_AUTO_APPROVE', { value: 'true' }).expect(400);
    await call('put', '/admin/business-rules/CREATOR_AUTO_APPROVE', { value: true }).expect(200);
    expect(h.recalc).not.toHaveBeenCalled();
  });

  it('changing the area limit recalculates the markets', async () => {
    await call('put', '/admin/business-rules/SIGNUP_AREA_LIMIT', { value: false }).expect(200);
    expect(h.recalc).toHaveBeenCalledTimes(1);
  });
});

describe('map point of a market', () => {
  const add = (extra: object) => call('post', '/admin/cities', { name: 'Orlando', country: 'US', ...extra });
  const saved = () => h.db.city.rows.find((c: any) => c.name === 'Orlando');
  const messages = (r: request.Response) => JSON.stringify(r.body);

  it.each([
    [{ lat: 200, lng: 10 }, 'Latitude must be a number from -90 to 90'],
    [{ lat: -90.1, lng: 10 }, 'Latitude must be a number from -90 to 90'],
    [{ lat: 28.5, lng: 181 }, 'Longitude must be a number from -180 to 180'],
    [{ lat: '28.5', lng: -81.4 }, 'Latitude must be a number from -90 to 90'],
    [{ lat: null, lng: -81.4 }, 'Latitude must be a number from -90 to 90'],
    [{ lat: 28.5 }, 'Give both latitude and longitude, or neither'],
    [{ lng: -81.4 }, 'Give both latitude and longitude, or neither'],
  ])('refuses %j and saves nothing', async (point, message) => {
    const r = await add(point).expect(400);
    expect(messages(r)).toContain(message);
    expect(saved()).toBeUndefined();
  });

  it('takes both, the limits themselves, or neither', async () => {
    await add({ lat: 90, lng: -180 }).expect(201);
    expect(saved()).toMatchObject({ lat: 90, lng: -180 });
    h.db.city.rows.splice(h.db.city.rows.indexOf(saved()), 1);
    await add({}).expect(201);
  });

  it('a change cannot leave half a point, but may move one side of a whole one', async () => {
    expect(messages(await call('patch', '/admin/cities/austin', { lat: 91 }).expect(400))).toContain('Latitude must be');
    await call('patch', '/admin/cities/austin', { lat: 30.5 }).expect(200);
    const austin = h.db.city.rows.find((c: any) => c.id === 'austin');
    Object.assign(austin, { lat: null, lng: null });
    expect(messages(await call('patch', '/admin/cities/austin', { lat: 30.5 }).expect(400))).toContain('Give both');
    expect(austin.lat).toBeNull();
    await call('patch', '/admin/cities/austin', { lat: 30.5, lng: -97.7 }).expect(200);
  });
});
