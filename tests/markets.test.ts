import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed, table } from './booking/fakes';

// ADR-0025: markets, who counts as live, and the steps to go live.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, tell: vi.fn(), joined: vi.fn(async () => 0) };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/tell', () => ({ tell: h.tell }));
vi.mock('../src/modules/Discovery/discovery.emptyState', async (orig) => ({ ...(await orig<object>()), notifyCreatorJoined: h.joined }));

import app from '../src/app';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { accept, requestBooking } from '../src/modules/Booking/booking.service';
import { isLive, LIVE_SQL, LIVE_WHERE, notLiveReasons, OPENING_SETTLED } from '../src/modules/CreatorProfile/creatorLive';
import { remoteCreators } from '../src/modules/Discovery/discovery.remote';
import { DiscoveryService } from '../src/modules/Discovery/discovery.service';
import { FavoriteService } from '../src/modules/Favorite/favorite.service';
import { GenreService } from '../src/modules/Genre/genre.service';
import { OfferService } from '../src/modules/Offer/offer.service';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';
import { handleStripeEvent } from '../src/modules/Payment/payment.service';
import { ProfileService } from '../src/modules/Profile/profile.service';
import { PublicService } from '../src/modules/Public/public.service';
import { recalcCreatorMarket, recalcMarkets } from '../src/modules/SignupArea/market.service';
import { marketOf } from '../src/modules/SignupArea/signupArea.rules';

const LIVE = { status: 'APPROVED', idStatus: 'VERIFIED', payoutReady: true, marketOpen: true } as const;
/** Each one alone is enough to not be live. */
const OFF: [string, unknown][] = [['status', 'PENDING'], ['idStatus', 'NONE'], ['payoutReady', false], ['marketOpen', false]];
const CITIES = [
  { id: 'aus', name: 'Austin, TX', label: null, region: 'TX', active: true, signupOpen: false, signupRadiusMi: 25, lat: 30.27, lng: -97.74 },
  { id: 'pb', name: 'Palm Beach', label: null, region: 'FL', active: true, signupOpen: true, signupRadiusMi: 25, lat: 26.71, lng: -80.05 },
  { id: 'mia', name: 'Miami', label: 'Miami-Dade', region: 'FL', active: true, signupOpen: true, signupRadiusMi: 25, lat: 25.76, lng: -80.19 },
];
const MIAMI = { lat: 25.76, lng: -80.19 };
const AUSTIN = { lat: 30.27, lng: -97.74 };
const CREATOR = 'creator-user-1';

const call = (id: string, method: 'get' | 'patch' | 'post', path: string, body: object = {}) => {
  const r = request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${jwt.sign({ id }, 'test-secret')}`);
  return method === 'get' ? r : r.send(body);
};
const codeOf = (p: Promise<unknown>) => p.then(() => 'none', (e: any) => `${e.statusCode}:${e.code ?? ''}`);
const setLimit = async (value: boolean) => {
  await h.db.businessRule.deleteMany({ where: { key: 'SIGNUP_AREA_LIMIT' } });
  await h.db.businessRule.create({ data: { key: 'SIGNUP_AREA_LIMIT', value } });
  clearBusinessRuleCache();
};
const creator = () => h.db.creatorProfile.rows[0];
/** Text of every raw query so far, nested parts included. */
const sqlSeen = () => h.db.$queryRaw.mock.calls.map((c: any[]) =>
  (c[0].sql ?? (c[0] as string[]).map((s, i) => s + (c[i + 1]?.sql ?? '')).join('')) as string);

let provider: ReturnType<typeof makeProvider>;

beforeEach(async () => {
  vi.clearAllMocks();
  const db: any = makeDb();
  h.db = db;
  for (const t of ['city', 'subscription', 'creatorAccessRedemption', 'portfolioItem', 'favorite', 'block', 'conversation', 'genre', 'userGenre', 'profileView', 'signupWaitlist', 'violation']) db[t] = table(t);
  db.creatorGenre = { count: async () => 1 };
  db.$queryRaw = vi.fn(async () => []);
  db.$executeRaw = vi.fn(async () => 1);
  const find = db.creatorProfile.findUnique;
  db.creatorProfile.findUnique = async (q: any) => {
    const r = await find(q);
    return r && { ...r, _count: { portfolio: db.portfolioItem.rows.filter((p: any) => p.creatorId === r.id).length } };
  };
  for (const c of CITIES) await db.city.create({ data: { ...c } });
  for (const [key, value] of Object.entries({ FREE_MAX_RADIUS_MI: 30, PLUS_MAX_RADIUS_MI: 0, TEASER_MAX_COUNT: 12 })) await db.businessRule.create({ data: { key, value } });
  provider = makeProvider();
  setPaymentProvider(provider);
  await setLimit(true);
});

describe('live', () => {
  it('needs all four, and the filters say the same', () => {
    expect(isLive(LIVE)).toBe(true);
    expect(LIVE_WHERE).toEqual(LIVE);
    for (const [key, value] of OFF) expect(isLive({ ...LIVE, [key]: value } as any)).toBe(false);
    expect(notLiveReasons({ status: 'DRAFT', idStatus: 'NONE', payoutReady: false, marketOpen: false })).toEqual(['approved', 'id', 'payout', 'market']);
    for (const part of [`cp."status" = 'APPROVED'`, `cp."idStatus" = 'VERIFIED'`, `cp."payoutReady" = true`, `cp."marketOpen" = true`]) expect(LIVE_SQL.sql).toContain(part);
  });
});

describe('only live creators are shown', () => {
  const q = { lat: 25.76, lng: -80.19 } as any;

  it('list, map, featured, search, locked pins, empty city and remote', async () => {
    await DiscoveryService.creators('viewer', q);
    await DiscoveryService.featured('viewer', q);
    await DiscoveryService.search('viewer', { ...q, q: 'photo' });
    await remoteCreators('viewer', {} as any);
    const sql = sqlSeen().filter((s: string) => s.includes('creator_profiles'));
    expect(sql).toHaveLength(8); // near and locked for each of the three, the empty city check, remote
    for (const s of sql) expect(s).toContain(LIVE_SQL.sql);
  });

  it('genre counts', async () => {
    await GenreService.listAdmin();
    await GenreService.report();
    const sql = sqlSeen().filter((s: string) => s.includes('creator_profiles'));
    expect(sql).toHaveLength(3);
    for (const s of sql) expect(s).toContain(LIVE_SQL.sql);
  });

  it('profile: others need a live creator, the creator always sees their own', async () => {
    h.db.user.findFirst = vi.fn(async () => null);
    await expect(DiscoveryService.getCreator('viewer', 'maker')).rejects.toMatchObject({ statusCode: 404 });
    expect(h.db.user.findFirst.mock.calls[0][0].where.creator).toEqual({ is: LIVE });
    await expect(DiscoveryService.getCreator('maker', 'maker')).rejects.toMatchObject({ statusCode: 404 });
    expect(h.db.user.findFirst.mock.calls[1][0].where.creator).toEqual({ isNot: null });
  });

  it('free times: live, or the creator, or a client with an open booking', async () => {
    h.db.creatorProfile.findFirst = vi.fn(async () => null);
    await expect(DiscoveryService.getAvailability('maker', '2030-01-05', new Date(), 'viewer')).rejects.toMatchObject({ statusCode: 404 });
    expect(h.db.creatorProfile.findFirst.mock.calls[0][0].where.OR).toEqual([
      LIVE, { userId: 'viewer' }, { status: 'APPROVED', bookings: { some: { clientId: 'viewer', status: { in: expect.any(Array) } } } },
    ]);
  });

  it('public pages: creator, city pages, counts and sitemap', async () => {
    const seen: any[] = [];
    const spy = (out: unknown) => vi.fn(async (a: any) => { seen.push(a.where.creator.is); return out; });
    Object.assign(h.db.user, { findFirst: spy(null), findMany: spy([]), count: spy(0) });
    await expect(PublicService.getCreator('ana')).rejects.toMatchObject({ statusCode: 404 });
    await PublicService.listCities();
    await PublicService.getCity('miami');
    await PublicService.sitemap();
    expect(seen).toHaveLength(1 + 3 + 2 + 1);
    for (const is of seen) expect(is).toMatchObject(LIVE);
  });

  it('favourites and the inspiration board, without blocked people either way', async () => {
    const saved = { userId: 'viewer', creator: { ...LIVE, user: { blocksMade: { none: { blockedId: 'viewer' } }, blocksReceived: { none: { blockerId: 'viewer' } } } } };
    h.db.favorite.findMany = vi.fn(async () => []);
    await FavoriteService.list('viewer');
    await ProfileService.getInspiration('viewer');
    expect(h.db.favorite.findMany.mock.calls.map((c: any) => c[0].where)).toEqual([saved, saved]);
  });

  it.each(OFF)('saving, offers and the page by handle, with %s = %s', async (key, value) => {
    await h.db.creatorProfile.create({ data: { id: 'cp', userId: 'maker', ...LIVE, [key]: value } });
    const page = { id: 'maker', handle: 'ana', mapVisibility: 'EVERYONE', deletedAt: null, suspendedAt: null, creator: { ...creator(), offers: [], portfolio: [] } };
    h.db.user.findUnique = async ({ where }: any) => (where.handle ? page : null);
    h.db.offer.findMany = vi.fn(async () => []);
    await h.db.businessRule.create({ data: { key: 'FREE_PORTFOLIO_LIMIT', value: 6 } });
    clearBusinessRuleCache();
    expect(await codeOf(FavoriteService.add('viewer', 'cp'))).toBe('404:');
    expect(await OfferService.listForCreator('viewer', 'cp')).toEqual([]);
    expect(h.db.offer.findMany).not.toHaveBeenCalled();
    expect((await ProfileService.getPublicByHandle('viewer', 'ana')).creator).toBeNull();
    const own = (await ProfileService.getPublicByHandle('maker', 'ana')).creator;
    expect(own).toMatchObject({ id: 'cp' });
    expect(own).not.toHaveProperty('payoutReady');
  });
});

describe('booking', () => {
  const book = () => requestBooking('client-1', { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true } as any);
  beforeEach(async () => {
    await seed(h.db);
    h.db.user.rows[0].signupAreaAt = new Date();
  });

  it.each(OFF)('409 CREATOR_NOT_LIVE with %s = %s, and nothing reaches Stripe', async (key, value) => {
    creator()[key] = value;
    expect(await codeOf(book())).toBe('409:CREATOR_NOT_LIVE');
    expect(provider.calls).toHaveLength(0);
    expect(h.db.booking.rows).toHaveLength(0);
  });

  it('a request made before the market closed can still be accepted', async () => {
    const { booking } = await book();
    creator().marketOpen = false;
    provider.piStatus = 'requires_capture';
    await handleStripeEvent({ id: 'evt_h', type: 'payment_intent.amount_capturable_updated', data: { object: { id: h.db.booking.rows[0].paymentIntentId, amount_capturable: 6000 } } } as any);
    await accept(CREATOR, booking.id);
    expect(h.db.booking.rows[0].status).toBe('ACCEPTED');
  });
});

describe('chat offers', () => {
  const CONV = '7f1f8f4e-0f43-4a53-9a5e-0d2d6f3d9b21';
  const send = () => call(CREATOR, 'post', '/chat-offers', {
    conversationId: CONV, title: 'Reel shoot', details: 'One hour in the park', durationMin: 60, format: 'IN_PERSON', priceCents: 6000, startsAt: inHours(72).toISOString(), expiresIn: 'H24',
  });
  const pay = (id: string) => call('client-1', 'post', `/chat-offers/${id}/accept`);
  beforeEach(async () => {
    await seed(h.db);
    Object.assign(h.db.user.rows[0], { signupAreaAt: new Date(), role: 'CLIENT' });
    Object.assign(h.db.user.rows[1], { role: 'CREATOR', creatorAccessAt: new Date() });
    await h.db.conversation.create({ data: { id: CONV, clientId: 'client-1', creatorId: 'creator-1' } });
  });

  it('a creator who is not live cannot send one', async () => {
    creator().marketOpen = false;
    const r = await send();
    expect([r.status, r.body.code, r.body.data]).toEqual([403, 'CREATOR_NOT_LIVE', { missing: ['market'] }]);
    expect(h.db.chatOffer.rows).toHaveLength(0);
  });

  it('an offer cannot be accepted any more, but a payment that was started may finish', async () => {
    const id = (await send()).body.data.id;
    creator().marketOpen = false;
    const refused = await pay(id);
    expect([refused.status, refused.body.code]).toEqual([409, 'CREATOR_NOT_LIVE']);
    expect(h.db.booking.rows).toHaveLength(0);
    creator().marketOpen = true;
    expect((await pay(id)).status).toBe(200);
    creator().marketOpen = false;
    provider.piStatus = 'requires_capture';
    await handleStripeEvent({ id: 'evt_1', type: 'payment_intent.amount_capturable_updated', data: { object: { id: h.db.booking.rows[0].paymentIntentId, amount_capturable: 6000 } } } as any);
    expect(h.db.booking.rows[0].status).toBe('ACCEPTED');
  });
});

describe('payouts change at Stripe', () => {
  const event = (id: string, on: boolean) => handleStripeEvent({ id, type: 'account.updated', data: { object: { id: 'acct_1', charges_enabled: on, payouts_enabled: on, details_submitted: true, capabilities: { transfers: 'active' } } } } as any);

  it('lost: offline and told once; back: no message to the creator, and people nearby may hear', async () => {
    await seed(h.db);
    Object.assign(creator(), { online: true, availableUntil: inHours(2) });
    expect(await event('e1', false)).toBe(true);
    expect(creator()).toMatchObject({ payoutReady: false, online: false, availableUntil: null });
    expect(await event('e2', false)).toBe(false);
    // Type "payout." cannot be muted, and no channel is left out: in-app, push and email.
    expect(h.tell.mock.calls).toEqual([[CREATOR, 'payout.action_needed', {}, expect.any(String), expect.any(String)]]);
    expect(h.joined).not.toHaveBeenCalled();
    expect(await event('e3', true)).toBe(true);
    expect(creator()).toMatchObject({ payoutReady: true, online: false });
    expect(h.tell).toHaveBeenCalledTimes(1);
    expect(h.joined).toHaveBeenCalledWith(CREATOR);
  });

  it('a live creator who loses payouts is not shown the old opening; one who never got live still is', async () => {
    await seed(h.db);
    const told = new Date();
    creator().openToldAt = told;
    await event('e1', false);
    expect(creator().openToldAt).toEqual(new Date(0));
    Object.assign(creator(), { payoutReady: true, idStatus: 'NONE', openToldAt: told });
    await event('e2', false);
    expect(creator().openToldAt).toEqual(told);
  });

  it('someone who left is not told', async () => {
    await seed(h.db);
    creator().status = 'LEFT';
    await event('e1', false);
    expect(h.tell).not.toHaveBeenCalled();
  });
});

describe('market of a creator', () => {
  it('SQL: closing ends "Available now"; the limit off opens everywhere; one or all creators', async () => {
    h.db.$queryRaw.mockResolvedValueOnce([{ marketOpen: false, online: false, availableUntil: null }]);
    expect(await recalcMarkets()).toBe(1);
    expect(await recalcCreatorMarket('u7')).toBeNull();
    await setLimit(false);
    await recalcMarkets();
    const [all, one, off] = h.db.$queryRaw.mock.calls.map((c: any) => c[0]);
    expect(all.sql).toContain('"online" = p."online" AND t."open"');
    expect(all.sql).toContain('c."signupOpen"');
    expect(all.values).toEqual([]);
    expect(one.sql).toContain('cp."userId" = ?');
    expect(one.values).toEqual(['u7']);
    expect(off.sql).not.toContain('"cities"');
    expect(off.sql).toContain('TRUE AS "open"');
  });

  it('switching a city off settles creators who were live there, and only then', async () => {
    await recalcMarkets(undefined, true);
    await recalcMarkets();
    const [off, other] = h.db.$queryRaw.mock.calls.map((c: any) => c[0].sql);
    expect(off).toMatch(/"openToldAt" = CASE WHEN NOT t."open" AND p."status" = 'APPROVED' AND p."idStatus" = 'VERIFIED' AND p."payoutReady" AND p."marketOpen"/);
    expect(other).not.toContain('openToldAt');
  });

  it('reads the limit through the transaction it is given', async () => {
    const tx = { businessRule: { findUnique: vi.fn(async () => ({ value: false })) }, $queryRaw: vi.fn(async () => []) };
    await recalcMarkets(tx as any);
    expect((tx.$queryRaw.mock.calls as any)[0][0].sql).not.toContain('"cities"');
    expect(h.db.$queryRaw).not.toHaveBeenCalled();
  });

  it('runs when the place or the city changes, not for other edits', async () => {
    await h.db.user.create({ data: { id: 'u1', role: 'CREATOR' } });
    await ProfileService.updateMe('u1', { bio: 'Hi' });
    expect(h.db.$queryRaw).not.toHaveBeenCalled();
    await ProfileService.updateMe('u1', MIAMI);
    await ProfileService.updateMe('u1', { homeCity: 'Miami' });
    expect(h.db.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it("never moves a creator's home city by the phone's position, only by a chosen city", async () => {
    await h.db.user.create({ data: { id: 'u1', role: 'CREATOR', lat: 33.75, lng: -84.39, homeCity: 'Atlanta' } });
    await h.db.creatorProfile.create({ data: { id: 'cp1', userId: 'u1', city: 'Atlanta', status: 'DRAFT' } });
    await ProfileService.updateMe('u1', MIAMI);
    expect(h.db.user.rows.find((u: any) => u.id === 'u1')).toMatchObject({ lat: 33.75, lng: -84.39 });
    await ProfileService.updateMe('u1', { ...MIAMI, homeCity: 'Miami' });
    expect(h.db.user.rows.find((u: any) => u.id === 'u1')).toMatchObject({ ...MIAMI, homeCity: 'Miami' });
    expect(h.db.creatorProfile.rows.find((c: any) => c.id === 'cp1').city).toBe('Miami');
  });

  it('prefers an On market, then the nearest', () => {
    const near = { ...CITIES[2], name: 'Near', signupOpen: false };
    const who = { ...MIAMI, homeCity: null };
    expect(marketOf(who, [near, CITIES[2]])?.id).toBe('mia');
    expect(marketOf(who, [{ ...CITIES[2], id: 'far', lat: 25.9 }, CITIES[2]])?.id).toBe('mia');
    expect(marketOf({ lat: 0, lng: 0, homeCity: 'Miami' }, CITIES)).toBeNull();
  });
});

describe('GET /signup-area/markets', () => {
  it('works without a login: open first, then by name, with the shown name and the plain city', async () => {
    const list = vi.spyOn(h.db.city, 'findMany').mockResolvedValue(CITIES);
    const r = await request(app).get('/api/v1/signup-area/markets').expect(200);
    expect(r.body.data).toEqual([
      { id: 'mia', name: 'Miami-Dade', city: 'Miami', region: 'FL', open: true, lat: 25.76, lng: -80.19 },
      { id: 'pb', name: 'Palm Beach', city: 'Palm Beach', region: 'FL', open: true, lat: 26.71, lng: -80.05 },
      { id: 'aus', name: 'Austin, TX', city: 'Austin', region: 'TX', open: false, lat: 30.27, lng: -97.74 },
    ]);
    expect((list.mock.calls as any)[0][0].where).toEqual({ active: true, lat: { not: null }, lng: { not: null } });
    await setLimit(false);
    expect((await request(app).get('/api/v1/signup-area/markets')).body.data.every((m: any) => m.open)).toBe(true);
  });
});

describe('waitlist consent', () => {
  it('true saves the time, nothing sent keeps it, false takes it back', async () => {
    await h.db.user.create({ data: { id: 'w', role: 'CLIENT', signupAreaAt: null, homeCity: null, ...AUSTIN } });
    h.db.signupWaitlist.upsert = async ({ where, create, update }: any) =>
      h.db.signupWaitlist.rows.length ? h.db.signupWaitlist.update({ where, data: update }) : h.db.signupWaitlist.create({ data: create });
    const join = (body: object) => call('w', 'post', '/signup-area/waitlist', body);
    const at = () => h.db.signupWaitlist.rows[0].consentAt;
    await join({ place: 'Austin', consent: true }).expect(200);
    expect(at()).toBeInstanceOf(Date);
    await join({}).expect(200);
    expect(at()).toBeInstanceOf(Date);
    await join({ consent: false }).expect(200);
    expect(at()).toBeNull();
    await join({ consent: 'yes' }).expect(400);
  });
});

describe('who counts as a creator for the area', () => {
  it('a used code or a profile: no area step, but not allowed as a client', async () => {
    for (const id of ['coded', 'profiled', 'plain']) await h.db.user.create({ data: { id, email: `${id}@x.test`, handle: id, role: 'CLIENT', signupAreaAt: null, homeCity: null, ...AUSTIN } });
    await h.db.creatorAccessRedemption.create({ data: { userId: 'coded', code: { kind: 'PERSONAL', code: 'MK-1' } } });
    await h.db.creatorProfile.create({ data: { userId: 'profiled', status: 'DRAFT' } });
    const seen: any = {};
    for (const id of ['coded', 'profiled', 'plain']) {
      const me = (await call(id, 'get', '/auth/me').expect(200)).body.data;
      seen[id] = [me.signupArea.allowed, me.signupArea.creator, me.onboarding.needsArea];
    }
    expect(seen).toEqual({ coded: [false, true, false], profiled: [false, true, false], plain: [false, false, true] });
    expect(h.db.user.rows.every((u: any) => u.signupAreaAt === null)).toBe(true);
  });
});

describe('GET /creator/me/go-live', () => {
  const goLive = async () => (await call('maker', 'get', '/creator/me/go-live').expect(200)).body.data;
  /** As the Persona webhook writes it. */
  const idChecked = () => Object.assign(h.db.user.rows.find((u: any) => u.id === 'maker'), { idStatus: 'VERIFIED', blueCheck: true });
  const setUp = async (profile: object = {}, items = 3) => {
    await h.db.user.create({ data: { id: 'maker', role: 'CREATOR', avatarUrl: 'x', idStatus: 'NONE', homeCity: null, ...MIAMI } });
    await h.db.creatorProfile.create({ data: { id: 'cp', userId: 'maker', displayName: 'Ana', city: 'Miami', status: 'DRAFT', idStatus: 'NONE', payoutReady: false, marketOpen: true, notifyOnOpen: true, openToldAt: null, ...profile } });
    for (let i = 0; i < items; i++) await h.db.portfolioItem.create({ data: { creatorId: 'cp' } });
  };

  it('needs a login', async () => {
    await request(app).get('/api/v1/creator/me/go-live').expect(401);
  });

  it('before the profile exists: a code holder has a draft, someone else has no status', async () => {
    await h.db.user.create({ data: { id: 'maker', role: 'CLIENT', idStatus: 'NONE', homeCity: null, ...AUSTIN } });
    expect(await goLive()).toMatchObject({ status: null, live: false, code: null });
    await h.db.creatorAccessRedemption.create({ data: { userId: 'maker', code: { kind: 'PERSONAL', code: 'MK-1' } } });
    expect(await goLive()).toEqual({
      status: 'DRAFT', live: false, justOpened: false, approvedBy: null, code: 'MK-1', market: { name: 'Austin, TX', open: false }, notifyOnOpen: true,
      steps: { profile: false, samples: false, approved: false, id: false, payout: false }, sampleCount: 0, samplesNeeded: 3, idStatus: 'NONE',
    });
    await call('maker', 'patch', '/creator/me/notify-on-open', { on: false }).expect(404);
  });

  it('the profile step and the samples step are separate', async () => {
    await setUp({}, 1);
    expect(await goLive()).toMatchObject({ status: 'DRAFT', market: { name: 'Miami-Dade', open: true }, sampleCount: 1, steps: { profile: true, samples: false } });
    creator().city = null;
    expect((await goLive()).steps.profile).toBe(false);
  });

  it.each([
    ['CREATOR_APPROVE', {}, 'REVIEW'], ['CREATOR_AUTO_APPROVED', { reason: 'PERSONAL' }, 'PERSONAL'],
    ['CREATOR_AUTO_APPROVED', { reason: 'RULE' }, 'RULE'], ['CREATOR_AUTO_APPROVED', {}, 'AGENCY'],
  ])('live by itself once every step is done; approved with %s %o', async (action, meta, by) => {
    await setUp(LIVE);
    idChecked();
    await h.db.auditLog.create({ data: { action, target: 'creator:cp', meta } });
    expect(await goLive()).toMatchObject({ live: true, approvedBy: by, steps: { profile: true, samples: true, approved: true, id: true, payout: true } });
  });

  it('justOpened only when told, open, and not live yet', async () => {
    await setUp({ status: 'APPROVED' });
    expect((await goLive()).justOpened).toBe(false);
    creator().openToldAt = new Date();
    expect((await goLive()).justOpened).toBe(true);
    creator().marketOpen = false;
    expect((await goLive()).justOpened).toBe(false);
    Object.assign(creator(), LIVE);
    idChecked();
    expect(await goLive()).toMatchObject({ live: true, justOpened: false });
    // Was live since: payouts lost a year later.
    Object.assign(creator(), { payoutReady: false, openToldAt: OPENING_SETTLED });
    expect(await goLive()).toMatchObject({ live: false, justOpened: false });
  });

  it.each([
    ['a first draft', {}, 'MK-1'], ['approved', { status: 'APPROVED' }, 'MK-1'],
    ['declined', { status: 'REJECTED', declinedAt: new Date(), declineReason: 'No' }, null], ['asked for more', { declineReason: 'More' }, null],
    ['sent again after that', { status: 'PENDING', declineReason: 'More' }, null], ['left and came back with a code', { status: 'LEFT' }, null],
  ])('code of someone who is %s', async (_n, profile, code) => {
    await setUp(profile);
    await h.db.creatorAccessRedemption.create({ data: { userId: 'maker', code: { kind: 'PERSONAL', code: 'MK-1' } } });
    expect((await goLive()).code).toBe(code);
  });

  it('PATCH notify-on-open saves only a boolean, only on the own profile', async () => {
    await setUp();
    await h.db.creatorProfile.create({ data: { id: 'other', userId: 'x', notifyOnOpen: true } });
    expect((await call('maker', 'patch', '/creator/me/notify-on-open', { on: false }).expect(200)).body.data.notifyOnOpen).toBe(false);
    expect(h.db.creatorProfile.rows.map((c: any) => c.notifyOnOpen)).toEqual([false, true]);
    await call('maker', 'patch', '/creator/me/notify-on-open', { on: 'no' }).expect(400);
  });
});
