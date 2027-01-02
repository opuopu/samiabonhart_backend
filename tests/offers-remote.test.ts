import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed, table } from './booking/fakes';

// ADR-0020: creator offers, remote booking rules, the remote list and the admin side, over HTTP.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/modules/Moderation/moderation.service', async (orig) => ({
  ...(await orig<object>()), hiddenUrls: vi.fn(async () => new Set(['https://cdn.test/flagged.jpg'])), visibleUrl: vi.fn(async (u: string | null) => u),
}));

import app from '../src/app';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { notify } from '../src/lib/notify';
import { shouldStore } from '../src/middlewares/idempotency';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const MAKER = 'creator-user-1';
const V1 = '/api/v1';
const bearer = (id: string) => ({ Authorization: `Bearer ${jwt.sign({ id, mfa: 1000 }, 'test-secret')}` });
const as = (id: string) => ({
  get: (p: string) => request(app).get(V1 + p).set(bearer(id)),
  post: (p: string, body: object = {}) => request(app).post(V1 + p).set(bearer(id)).send(body),
  patch: (p: string, body: object) => request(app).patch(V1 + p).set(bearer(id)).send(body),
  del: (p: string) => request(app).delete(V1 + p).set(bearer(id)),
});
const plus = (userId: string) => h.db.subscription.create({ data: { userId, status: 'ACTIVE', periodEnd: inHours(100) } });
const setRule = async (key: string, value: unknown) => {
  h.db.businessRule.rows.splice(0, h.db.businessRule.rows.length, ...h.db.businessRule.rows.filter((r: any) => r.key !== key));
  await h.db.businessRule.create({ data: { key, value } });
  clearBusinessRuleCache();
};
const offer = (id: string, over: object = {}) =>
  h.db.offer.create({ data: { id, creatorId: 'creator-1', kind: 'CUSTOM', title: id, description: 'About it', format: 'IN_PERSON', mode: null, durationMin: 30, priceCents: 3000, currency: 'usd', active: true, hiddenAt: null, hiddenReason: null, ...over } });
const custom = (over: object = {}) => ({ kind: 'CUSTOM', title: 'Quick review', description: 'I look at your reel', durationMin: 30, format: 'IN_PERSON', priceCents: 3000, ...over });
const row = (id: string) => h.db.offer.rows.find((o: any) => o.id === id);
const book = (offerId: string, over: object = {}) =>
  as(CLIENT).post('/bookings', { offerId, startsAt: inHours(72).toISOString(), agree: true, ...over });

const REMOTE = '7f1f8f4e-0f43-4a53-9a5e-0d2d6f3d9b11';
const NORMAL = '7f1f8f4e-0f43-4a53-9a5e-0d2d6f3d9b12';

beforeEach(async () => {
  h.db = makeDb();
  for (const t of ['subscription', 'violation', 'block', 'adminUser']) h.db[t] = table(t);
  h.db.$queryRaw = vi.fn(async () => []);
  h.db.offer.delete = vi.fn(async ({ where }: any) => h.db.offer.deleteMany({ where }));
  setPaymentProvider(makeProvider());
  clearBusinessRuleCache();
  await seed(h.db);
  Object.assign(h.db.user.rows.find((u: any) => u.id === CLIENT), { role: 'CLIENT' });
  Object.assign(h.db.user.rows.find((u: any) => u.id === MAKER), { role: 'BOTH', blueCheck: true, creatorAccessAt: new Date() });
  await setRule('MIN_OFFER_PRICE_CENTS', 1500);
  for (const [key, value] of [['FREE_MAX_RADIUS_MI', 30], ['PLUS_MAX_RADIUS_MI', 0], ['TEASER_MAX_COUNT', 12]] as const) await setRule(key, value);
});

describe('creator offers', () => {
  it('creates a custom offer; the old body still makes a standard one', async () => {
    const r = await as(MAKER).post('/offers', custom());
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ kind: 'CUSTOM', description: 'I look at your reel', format: 'IN_PERSON', hidden: false, paused: false });
    const old = await as(MAKER).post('/offers', { title: 'Photos', mode: 'FORME', goals: ['PHOTO'], durationMin: 90, priceCents: 5050 });
    expect(old.status).toBe(201);
    expect(old.body.data.kind).not.toBe('CUSTOM');
  });

  it('402 offer_requires_plus for a creator without Plus: create, edit, switch on; off and delete stay open', async () => {
    const need = (r: request.Response) => {
      expect(r.status).toBe(402);
      expect(r.body).toMatchObject({ upgrade: true, reason: 'offer_requires_plus', data: { upgrade: true, reason: 'offer_requires_plus' } });
    };
    need(await as(MAKER).post('/offers', custom({ format: 'VIDEO' })));
    await offer('video', { format: 'VIDEO' });
    await offer('here');
    need(await as(MAKER).patch('/offers/video', { title: 'New' }));
    need(await as(MAKER).patch('/offers/video', { active: true }));
    need(await as(MAKER).patch('/offers/video', { active: false, title: 'New' }));
    need(await as(MAKER).patch('/offers/here', { format: 'AUDIO' }));
    expect(row('video').title).toBe('video');
    expect((await as(MAKER).patch('/offers/video', { active: false })).status).toBe(200);
    expect(row('video').active).toBe(false);
    expect((await as(MAKER).del('/offers/video')).status).toBe(200);
    await plus(MAKER);
    expect((await as(MAKER).post('/offers', custom({ format: 'VIDEO' }))).status).toBe(201);
  });

  it('a sixth active custom offer is 409, on create and on switching on; the number follows the rule', async () => {
    for (let i = 0; i < 5; i++) await offer(`o${i}`);
    await offer('off', { active: false });
    const r = await as(MAKER).post('/offers', custom());
    expect(r.status).toBe(409);
    expect(r.body.message).toBe('You can have up to 5 active offers. Switch one off first');
    expect((await as(MAKER).patch('/offers/off', { active: true })).status).toBe(409);
    expect((await as(MAKER).patch('/offers/o1', { active: true, title: 'Same place' })).status).toBe(200);
    expect((await as(MAKER).post('/offers', custom({ active: false }))).status).toBe(201);
    await setRule('CUSTOM_OFFERS_MAX_ACTIVE', 6);
    expect((await as(MAKER).patch('/offers/off', { active: true })).status).toBe(200);
  });

  it.each([
    ['title', 'Call 5 5 5 1 2 3 4 5 6 7'],
    ['description', 'reach out: 5 5 5 - 1 2 3 - 4 5 6 7'],
    ['description', 'five five five one two three four'],
    ['description', 'ana@mail.com'],
  ])('blocks contact details in the %s: %s', async (field, text) => {
    await offer('mine');
    for (const r of [await as(MAKER).post('/offers', custom({ [field]: text })), await as(MAKER).patch('/offers/mine', { [field]: text })]) {
      expect(r.status).toBe(400);
      expect(r.body.message).toBe('Keep contact details in the app');
    }
    expect(h.db.violation.rows).toHaveLength(2);
    expect(h.db.offer.rows.filter((o: any) => o.kind === 'CUSTOM')).toHaveLength(1);
  });

  it('keeps the price inside the limits, in whole dollars, and the lengths to the list', async () => {
    await offer('mine');
    for (const bad of [{ priceCents: 1400 }, { priceCents: 50100 }, { priceCents: 3050 }, { durationMin: 20 }]) {
      expect((await as(MAKER).post('/offers', custom(bad))).status).toBe(400);
      expect((await as(MAKER).patch('/offers/mine', bad)).status).toBe(400);
    }
    for (const priceCents of [1500, 50000]) expect((await as(MAKER).patch('/offers/mine', { priceCents })).status).toBe(200);
    await setRule('MAX_OFFER_PRICE_CENTS', 20000);
    expect((await as(MAKER).patch('/offers/mine', { priceCents: 20100 })).status).toBe(400);
  });

  it('kind cannot change, and other people and chat copies are out of reach', async () => {
    await offer('mine');
    await offer('chat', { kind: 'CHAT' });
    await offer('theirs', { creatorId: 'creator-2' });
    expect((await as(MAKER).patch('/offers/mine', { kind: 'STANDARD' })).status).toBe(400);
    expect((await as(MAKER).post('/offers', { ...custom(), kind: 'CHAT' })).status).toBe(400);
    expect((await as(MAKER).patch('/offers/chat', { title: 'x' })).status).toBe(404);
    expect((await as(MAKER).patch('/offers/theirs', { title: 'x' })).status).toBe(403);
    expect((await as(MAKER).del('/offers/theirs')).status).toBe(403);
  });
});

describe('who sees which offers', () => {
  beforeEach(async () => {
    Object.assign(row('offer-1'), { kind: 'STANDARD', format: 'IN_PERSON' });
    await offer('custom');
    await offer('video', { format: 'VIDEO' });
    await offer('hidden', { hiddenAt: new Date(), hiddenReason: 'spam' });
    await offer('off', { active: false });
    await offer('chat', { kind: 'CHAT' });
  });
  const ids = (r: request.Response) => r.body.data.map((o: any) => o.id);

  it('remote offers disappear while the creator has no Plus, and come back by themselves', async () => {
    const before = await as(CLIENT).get('/offers/creator/creator-1');
    expect(ids(before)).toEqual(['offer-1', 'custom']);
    expect(JSON.stringify(before.body)).not.toMatch(/hidden|spam/);
    await plus(MAKER);
    const after = await as(CLIENT).get('/offers/creator/creator-1');
    expect(ids(after)).toEqual(['offer-1', 'custom', 'video']);
    expect(after.body.data.map((o: any) => o.locked)).toEqual([false, false, true]);
    await plus(CLIENT);
    expect((await as(CLIENT).get('/offers/creator/creator-1')).body.data[2].locked).toBe(false);
  });

  it('the owner sees all but chat copies, with hidden and paused, never the reason', async () => {
    const r = await as(MAKER).get('/offers/mine');
    expect(ids(r).sort()).toEqual(['custom', 'hidden', 'off', 'offer-1', 'video']);
    const by = Object.fromEntries(r.body.data.map((o: any) => [o.id, o]));
    expect(by.hidden).toMatchObject({ hidden: true, paused: false });
    expect(by.video).toMatchObject({ hidden: false, paused: true });
    expect(JSON.stringify(r.body)).not.toContain('spam');
  });
});

describe('booking an offer', () => {
  beforeEach(async () => {
    await offer(REMOTE, { title: 'Video review', format: 'VIDEO' });
    await offer(NORMAL, { title: 'Walk', durationMin: 45 });
  });

  it('409 while remote sessions are off, even with Plus on both sides, and nothing is charged', async () => {
    await plus(CLIENT);
    await plus(MAKER);
    const r = await book(REMOTE);
    expect(r.status).toBe(409);
    expect(r.body.message).toBe('Video and phone chats open soon');
    expect(h.db.booking.rows).toHaveLength(0);
  });

  it('402 for a client without Plus, 409 for a creator without Plus, then it works', async () => {
    await setRule('REMOTE_SESSIONS_ENABLED', true);
    const r = await book(REMOTE);
    expect(r.status).toBe(402);
    expect(r.body).toMatchObject({ upgrade: true, reason: 'remote_requires_plus' });
    expect(shouldStore(402)).toBe(false); // the same Idempotency-Key works after buying Plus
    await plus(CLIENT);
    const paused = await book(REMOTE);
    expect(paused.status).toBe(409);
    expect(paused.body.message).toBe('This offer is not available right now');
    await plus(MAKER);
    expect((await book(REMOTE, { kind: 'NOW' })).status).toBe(400);
    const ok = await book(REMOTE, { placeText: 'My home' });
    expect(ok.status).toBe(201);
    expect(ok.body.data.booking).toMatchObject({ whereKind: 'VIDEO_CALL', placeText: null, format: 'VIDEO', offerTitle: 'Video review', durationMin: 30 });
  });

  it('switching remote sessions off again stops the creator from accepting', async () => {
    await setRule('REMOTE_SESSIONS_ENABLED', true);
    await plus(CLIENT);
    await plus(MAKER);
    const { body } = await book(REMOTE, { useCredit: false });
    const b = h.db.booking.rows.find((x: any) => x.id === body.data.booking.id);
    await h.db.ledgerEntry.create({ data: { bookingId: b.id, kind: 'HOLD', amountCents: 3000, idempotencyKey: `${b.id}:card_hold` } });
    await setRule('REMOTE_SESSIONS_ENABLED', false);
    const r = await as(MAKER).post(`/bookings/${b.id}/accept`);
    expect(r.status).toBe(409);
    expect(r.body.message).toBe('Video and phone chats open soon');
    expect(b.status).toBe('REQUESTED');
  });

  it('hidden is 409, a chat copy is 404, and an in-person offer still needs a place', async () => {
    expect((await book(NORMAL)).status).toBe(400);
    row(NORMAL).hiddenAt = new Date();
    expect((await book(NORMAL, { whereKind: 'CREATOR_SPOT' })).status).toBe(409);
    Object.assign(row(NORMAL), { hiddenAt: null, kind: 'CHAT' });
    expect((await book(NORMAL, { whereKind: 'CREATOR_SPOT' })).status).toBe(404);
  });

  it('a booking keeps its title, length and format after the offer is edited', async () => {
    const { body } = await book(NORMAL, { whereKind: 'CREATOR_SPOT' });
    expect((await as(MAKER).patch(`/offers/${NORMAL}`, { title: 'Run', durationMin: 60, priceCents: 9000 })).status).toBe(200);
    const snapshot = { offerTitle: 'Walk', durationMin: 45, format: 'IN_PERSON', priceCents: 3000 };
    expect((await as(CLIENT).get(`/bookings/${body.data.booking.id}`)).body.data).toMatchObject(snapshot);
    expect((await as(CLIENT).get('/bookings')).body.data[0]).toMatchObject(snapshot);
  });
});

describe('GET /creators/remote', () => {
  const found = { id: 'u9', displayName: 'Ana', handle: 'ana', avatarUrl: 'https://cdn.test/flagged.jpg', skills: ['Reels', 'Photo'], city: 'Austin', distanceM: 1609.344 * 900.4, ratingAvg: 4.86, formats: ['VIDEO'], fromPriceCents: 2500, total: 21 };

  it('is locked without a price for a free viewer, open for Plus', async () => {
    h.db.$queryRaw.mockResolvedValue([found]);
    const free = await as(CLIENT).get('/creators/remote?format=VIDEO&page=2');
    expect(free.status).toBe(200);
    expect(free.body.data).toEqual([{ id: 'u9', displayName: 'Ana', handle: 'ana', avatarUrl: null, verified: false, headline: 'Reels, Photo', city: 'Austin', distanceMi: 900, rating: 4.9, formats: ['VIDEO'], fromPriceCents: null, locked: true }]);
    expect(free.body.meta).toMatchObject({ page: 2, total: 21 });
    await plus(CLIENT);
    expect((await as(CLIENT).get('/creators/remote?format=VIDEO')).body.data[0]).toMatchObject({ fromPriceCents: 2500, locked: false });
  });

  it('asks only for Plus creators with a listed remote offer, without blocked users', async () => {
    await as(CLIENT).get('/creators/remote?format=AUDIO');
    const q = h.db.$queryRaw.mock.calls[0][0];
    for (const part of ['"subscriptions"', '"hiddenAt" IS NULL', `"kind" <> 'CHAT'`, '"blocks"', `"idStatus" = 'VERIFIED'`, '"ratingAvg" DESC NULLS LAST']) expect(q.sql).toContain(part);
    expect(q.values).toContain('AUDIO');
    expect((await as(CLIENT).get('/creators/remote?format=IN_PERSON')).status).toBe(400);
  });

  it('the discovery format filter needs a Plus creator for remote, and other lists ignore remote offers', async () => {
    await as(CLIENT).get('/creators?lat=30&lng=-97&format=VIDEO');
    const q = h.db.$queryRaw.mock.calls[0][0];
    expect(q.sql).toContain('::"OfferFormat"');
    expect(q.sql.split('"subscriptions"').length).toBe(3); // twice: the featured label and the format filter
    expect(q.values).toContain('VIDEO');
    h.db.$queryRaw.mockClear();
    await as(CLIENT).get('/creators?lat=30&lng=-97');
    expect(h.db.$queryRaw.mock.calls[0][0].values).toContain('IN_PERSON');
  });
});

describe('admin offers', () => {
  const ADMIN = 'admin-user';
  const admin = () => as(ADMIN);
  beforeEach(async () => {
    await h.db.user.create({ data: { id: ADMIN, email: 'a@x.test', role: 'ADMIN' } });
    await h.db.adminUser.create({ data: { id: 'a1', email: 'a@x.test', role: 'ADMIN', totpEnabledAt: new Date(1000) } });
    await offer('mine');
  });
  const audit = () => h.db.auditLog.rows.map((a: any) => a.action);

  it('is closed to app users; SUPPORT may read but not change', async () => {
    expect((await request(app).get(`${V1}/admin/offers`)).status).toBe(401);
    for (const id of [CLIENT, MAKER]) {
      expect((await as(id).get('/admin/offers')).status).toBe(403);
      expect((await as(id).post('/admin/offers/mine/hide', { reason: 'x' })).status).toBe(403);
    }
    h.db.adminUser.rows[0].role = 'SUPPORT';
    h.db.offer.findMany = vi.fn(async () => []);
    expect((await admin().get('/admin/offers')).status).toBe(200);
    expect((await admin().post('/admin/offers/mine/hide', { reason: 'x' })).status).toBe(403);
    expect((await admin().post('/admin/offers/mine/unhide')).status).toBe(403);
    expect((await admin().del('/admin/offers/mine')).status).toBe(403);
    expect(row('mine').hiddenAt).toBeNull();
    expect(audit()).toEqual([]);
  });

  it('lists custom offers with the filters and the agreed row', async () => {
    const { creatorId, kind, mode, createdAt, ...shown } = row('mine');
    void creatorId; void kind; void mode; void createdAt;
    h.db.offer.findMany = vi.fn(async () => [{ ...shown, creator: { displayName: 'Ana', user: { handle: 'ana' } } }]);
    const r = await admin().get('/admin/offers?search=an&format=VIDEO&status=hidden&page=1');
    expect(r.body.data[0]).toEqual({
      id: 'mine', title: 'mine', description: 'About it', format: 'IN_PERSON', durationMin: 30, priceCents: 3000, currency: 'usd',
      active: true, hidden: false, hiddenReason: null, creator: { displayName: 'Ana', handle: 'ana' },
    });
    expect(h.db.offer.findMany.mock.calls[0][0].where).toMatchObject({ kind: 'CUSTOM', format: 'VIDEO', hiddenAt: { not: null } });
  });

  it('hides, shows again and removes, each with an audit entry', async () => {
    expect((await admin().post('/admin/offers/mine/hide', {})).status).toBe(400);
    expect((await admin().post('/admin/offers/mine/hide', { reason: 'Spam' })).status).toBe(200);
    expect(row('mine')).toMatchObject({ hiddenReason: 'Spam', hiddenAt: expect.any(Date) });
    expect((await admin().post('/admin/offers/mine/hide', { reason: 'Again' })).status).toBe(409);
    expect((await admin().post('/admin/offers/mine/unhide')).status).toBe(200);
    expect(row('mine').hiddenAt).toBeNull();
    await h.db.booking.create({ data: { offerId: 'mine' } });
    expect((await admin().del('/admin/offers/mine')).body.data).toEqual({ removed: false, deactivated: true });
    expect(row('mine')).toMatchObject({ active: false, hiddenAt: expect.any(Date) });
    await offer('unused');
    expect((await admin().del('/admin/offers/unused')).body.data).toEqual({ removed: true, deactivated: false });
    expect(row('unused')).toBeUndefined();
    expect((await admin().post('/admin/offers/offer-1/hide', { reason: 'x' })).status).toBe(404);
    expect(audit()).toEqual(['OFFER_HIDE', 'OFFER_UNHIDE', 'OFFER_REMOVE', 'OFFER_REMOVE']);
  });

  it('tells the creator when an offer is hidden, shown again or removed, once each', async () => {
    vi.mocked(notify).mockClear();
    const told = () => vi.mocked(notify).mock.calls.map((c) => [c[0], c[1], c[3].body]);
    await admin().post('/admin/offers/mine/hide', { reason: 'Price is not clear.' });
    await admin().post('/admin/offers/mine/hide', { reason: 'Again' }); // 409
    await admin().post('/admin/offers/mine/unhide');
    await admin().post('/admin/offers/mine/unhide'); // 409
    await h.db.booking.create({ data: { offerId: 'mine' } });
    await admin().del('/admin/offers/mine');
    await admin().del('/admin/offers/mine');
    await offer('unused');
    await admin().del('/admin/offers/unused');
    await admin().del('/admin/offers/unused'); // 404
    expect(told()).toEqual([
      [MAKER, 'policy.offer_hidden', 'Clients cannot see "mine" for now. Reason: Price is not clear.'],
      [MAKER, 'policy.offer_shown', 'Clients can see "mine" again.'],
      [MAKER, 'policy.offer_removed', 'Makora removed "mine". Bookings you already have stay as they are.'],
      [MAKER, 'policy.offer_removed', 'Makora removed "unused".'],
    ]);
  });

  it('the remote switch takes a real boolean only', async () => {
    vi.stubEnv('DAILY_API_KEY', 'daily-test-key');
    h.db.businessRule.upsert = vi.fn(async ({ create }: any) => create);
    expect((await request(app).put(`${V1}/admin/business-rules/REMOTE_SESSIONS_ENABLED`).set(bearer(ADMIN)).send({ value: 'true' })).status).toBe(400);
    expect((await request(app).put(`${V1}/admin/business-rules/REMOTE_SESSIONS_ENABLED`).set(bearer(ADMIN)).send({ value: true })).status).toBe(200);
    expect(h.db.businessRule.upsert.mock.calls[0][0].create.value).toBe(true);
    vi.unstubAllEnvs();
  });

  it('the remote switch cannot go on without the Daily key, but can always go off', async () => {
    vi.stubEnv('DAILY_API_KEY', '');
    h.db.businessRule.upsert = vi.fn(async ({ create }: any) => create);
    const put = (value: boolean) => request(app).put(`${V1}/admin/business-rules/REMOTE_SESSIONS_ENABLED`).set(bearer(ADMIN)).send({ value });
    expect((await put(true)).status).toBe(409);
    expect(h.db.businessRule.upsert).not.toHaveBeenCalled();
    expect((await put(false)).status).toBe(200);
    vi.unstubAllEnvs();
  });
});
