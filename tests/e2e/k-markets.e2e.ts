import { readFileSync } from 'fs';
import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { outbox as mails, pushes } from './fakes';
import {
  admin, api, bearer, client, connectPayout, fillCreatorProfile, grantCreatorAccess, holdCard, HOUR, idem, personaWebhook, prisma,
  setRole, signUp, stripeWebhook, TUser, V1,
} from './helpers';

// Journey k: markets, creators from any city, and the steps to go live (ADR-0025). The area limit is on in this file.

const MIAMI = { lat: 25.76, lng: -80.19, homeCity: 'Miami' };
const ATLANTA = { lat: 33.75, lng: -84.39, homeCity: 'Atlanta' };
const DENVER = { lat: 39.74, lng: -104.99, homeCity: 'Denver' };
type TPlace = typeof MIAMI;
type TMaker = TUser & { profileId: string; offerId: string; handle: string };

let boss: TUser;
let buyer: TUser; // came in through Miami, now stands in Atlanta
let miamiClient: TUser;
let agency: TMaker; // the agency creator in Atlanta
let atlantaId: string;
let hoursAhead = 72;

async function until(check: () => Promise<boolean> | boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out');
}

/** Each person has their own phone, so their own address for the request limit of the app. */
const ips = new Map<string, string>();
const ipOf = (u: TUser) => ips.get(u.id) ?? ips.set(u.id, `10.0.0.${ips.size + 1}`).get(u.id)!;

async function send(u: TUser, method: 'get' | 'post' | 'patch' | 'put', url: string, body?: object, status: number | null = 200) {
  const req = api()[method](`${V1}${url}`).set(bearer(u)).set('X-Forwarded-For', ipOf(u));
  const r = await (body ? req.send(body) : req);
  if (status !== null) expect(r.status, `${method} ${url}: ${JSON.stringify(r.body)}`).toBe(status);
  return r;
}

const goLive = async (u: TUser) => (await send(u, 'get', '/creator/me/go-live')).body.data;
const flip = async (id: string, signupOpen: boolean) => (await send(boss, 'patch', `/admin/cities/${id}`, { signupOpen })).body.data;
const row = (id: string) => prisma.creatorProfile.findUniqueOrThrow({ where: { id } });
const openMails = (u: TUser, city: string) => mails.filter((m) => m.to === u.email && m.subject === `Makora is open in ${city}`).length;
const notices = (u: TUser, type: string) => prisma.notification.count({ where: { userId: u.id, type } });
const pushesTo = (token: string, type: string) =>
  (pushes as { to: string; data?: { type?: string } }[]).filter((p) => p.to === token && p.data?.type === type).length;

async function newCode(kind: 'AGENCY' | 'PERSONAL') {
  return (await send(boss, 'post', '/admin/creator-codes', { kind, maxUses: 1 }, 201)).body.data.code as string;
}

/** Sign-up, code (or access given by hand), place, profile with photo, genre and samples, and a service. Not submitted yet. */
async function maker(tag: string, place: TPlace, code: string | null, role: 'CREATOR' | 'BOTH' = 'CREATOR'): Promise<TMaker> {
  const u = await signUp(tag);
  if (code) await send(u, 'post', '/creator-access/redeem', { code });
  else await grantCreatorAccess(u);
  await setRole(u, role);
  await send(u, 'patch', '/me', place);
  let r = await send(u, 'post', '/creator/me', { displayName: `${tag} Maker`, city: place.homeCity, skills: ['Photographer'] }, null);
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  const profileId = r.body.data.id as string;
  r = await send(u, 'post', '/offers', { title: 'Reel session', mode: 'FORME', goals: ['REEL'], durationMin: 60, priceCents: 6000 }, null);
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  await fillCreatorProfile(u, null);
  const handle = `${tag}.maker`;
  await send(u, 'patch', '/auth/me/handle', { handle });
  await send(u, 'patch', '/me/settings', { publicProfile: true });
  return { ...u, profileId, offerId: r.body.data.id, handle };
}

const submit = async (m: TMaker) => (await send(m, 'post', '/creator/me/submit')).body.data;

async function verifyId(u: TUser) {
  const r = await send(u, 'post', '/verification/session', {});
  expect((await personaWebhook(r.body.data.inquiryId, 'approved')).status).toBe(200);
}

async function liveMaker(tag: string, place: TPlace, code: string, role: 'CREATOR' | 'BOTH' = 'CREATOR') {
  const m = await maker(tag, place, code, role);
  expect((await submit(m)).status).toBe('APPROVED');
  await verifyId(m);
  await connectPayout(m, m.profileId);
  return m;
}

/** A new time for each try, so one booking never blocks the next. */
const book = (c: TUser, offerId: string) =>
  api().post(`${V1}/bookings`).set(bearer(c)).set('Idempotency-Key', idem()).send({
    offerId, startsAt: new Date(Date.now() + (hoursAhead += 5) * HOUR).toISOString(), whereKind: 'MY_LOCATION', placeText: 'City hall, main door', agree: true,
  });

async function refused(c: TUser, offerId: string, status: number, code: string) {
  const before = await prisma.booking.count();
  const r = await book(c, offerId);
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  expect(r.body.code).toBe(code);
  expect(await prisma.booking.count()).toBe(before);
}

/** A client in the same city looks around, opens the profile and the public page. */
async function expectShown(m: TMaker, place: TPlace, shown: boolean) {
  const viewer = place === MIAMI ? miamiClient : buyer;
  const list = await send(viewer, 'get', `/creators?lat=${place.lat}&lng=${place.lng}&radiusMi=20&goal=REEL`);
  const ids = list.body.data.creators.map((c: { id: string }) => c.id);
  const page = await api().get(`${V1}/public/creators/${m.handle}`);
  const profile = await send(viewer, 'get', `/profiles/${m.handle}`);
  expect({ listed: ids.includes(m.id), page: page.status, creator: !!profile.body.data.creator })
    .toEqual({ listed: shown, page: shown ? 200 : 404, creator: shown });
  await send(viewer, 'get', `/creators/${m.id}`, undefined, shown ? 200 : 404);
}

beforeAll(async () => {
  // One city was there before; the data lines of migration 0031 make the other markets from it.
  await prisma.city.create({ data: { name: 'Miami', country: 'US', lat: 25.76, lng: -80.19, signupOpen: true } });
  const sql = readFileSync(path.join(__dirname, '../../prisma/migrations/0031_markets/migration.sql'), 'utf8');
  const data = sql.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter((s) => /^(UPDATE|INSERT)/.test(s));
  expect(data).toHaveLength(2);
  for (const s of data) await prisma.$executeRawUnsafe(s);
  const made = await prisma.city.findMany({ orderBy: { name: 'asc' }, select: { name: true, label: true, region: true, signupOpen: true, signupRadiusMi: true } });
  const on = { region: 'FL', signupOpen: true, signupRadiusMi: 25 };
  expect(made).toEqual([{ name: 'Broward', label: null, ...on }, { name: 'Miami', label: 'Miami-Dade', ...on }, { name: 'Palm Beach', label: null, ...on }]);

  boss = await admin();
  await send(boss, 'put', '/admin/business-rules/SIGNUP_AREA_LIMIT', { value: true });
  const city = await send(boss, 'post', '/admin/cities', { name: 'Atlanta', region: 'GA', country: 'US', lat: 33.75, lng: -84.39, signupRadiusMi: 25 }, 201);
  atlantaId = city.body.data.id;
  expect(city.body.data).toMatchObject({ signupOpen: false, queued: { clients: 0, creators: 0 } });

  buyer = await signUp('buyer');
  expect((await send(buyer, 'patch', '/me', MIAMI)).body.data.signupArea.allowed).toBe(true);
  // Let in once, they stay in when they travel.
  expect((await send(buyer, 'patch', '/me', ATLANTA)).body.data.signupArea.allowed).toBe(true);
  miamiClient = await client('local', MIAMI.lat, MIAMI.lng);
});

describe('journey k: markets and creator go-live (ADR-0025)', () => {
  it('a. an agency creator in a closed city is approved without ID or payouts, and stays hidden', async () => {
    const markets = (await api().get(`${V1}/signup-area/markets`)).body.data;
    expect(markets.map((m: { name: string; open: boolean }) => [m.name, m.open])).toEqual([['Broward', true], ['Miami-Dade', true], ['Palm Beach', true], ['Atlanta', false]]);

    agency = await maker('agency', ATLANTA, await newCode('AGENCY'));
    await send(agency, 'post', '/devices', { pushToken: 'ExponentPushToken[agency]', platform: 'ios' }, null);
    const me = (await send(agency, 'get', '/auth/me')).body.data;
    expect(me.onboarding.needsArea).toBe(false);
    expect(me.signupArea).toMatchObject({ limited: true, allowed: false, creator: true });
    expect(await goLive(agency)).toMatchObject({ status: 'DRAFT', live: false, steps: { profile: true, samples: true, approved: false, id: false, payout: false } });

    expect(await submit(agency)).toMatchObject({ status: 'APPROVED', featured: true });
    expect(await goLive(agency)).toMatchObject({
      status: 'APPROVED', live: false, justOpened: false, approvedBy: 'AGENCY', market: { name: 'Atlanta', open: false }, notifyOnOpen: true,
      steps: { profile: true, samples: true, approved: true, id: false, payout: false },
    });
    // Being a creator never lets them in as a client.
    expect((await prisma.user.findUniqueOrThrow({ where: { id: agency.id } })).signupAreaAt).toBeNull();

    await expectShown(agency, ATLANTA, false);
    await refused(buyer, agency.offerId, 409, 'CREATOR_NOT_LIVE');
    const online = await send(agency, 'patch', '/creator/me/online', { online: true }, 403);
    expect(online.body.code).toBe('CREATOR_NOT_LIVE');
    // They still see their own page.
    await send(agency, 'get', `/creators/${agency.id}`);
  });

  it('b. opening the city tells each person once; the last steps make the creator live; Off hides, On again is silent', async () => {
    const waiter = await signUp('waiter');
    expect((await send(waiter, 'patch', '/me', ATLANTA)).body.data.signupArea).toMatchObject({ allowed: false, creator: false });
    expect((await send(waiter, 'post', '/signup-area/waitlist', { place: 'Atlanta', consent: true })).body.data.waiting).toBe(true);
    // The creator is on the list too, and still gets one message only.
    await send(agency, 'post', '/signup-area/waitlist', { place: 'Atlanta' });

    expect((await flip(atlantaId, true)).queued).toEqual({ clients: 1, creators: 1 });
    await until(() => openMails(waiter, 'Atlanta') > 0 && openMails(agency, 'Atlanta') > 0);
    await until(async () => (await notices(waiter, 'signup.area_open')) > 0);
    expect((await send(waiter, 'get', '/auth/me')).body.data.onboarding.needsArea).toBe(false);
    expect(await goLive(agency)).toMatchObject({ live: false, justOpened: true, market: { name: 'Atlanta', open: true } });
    await expectShown(agency, ATLANTA, false); // the city alone is not enough

    await verifyId(agency);
    expect(await goLive(agency)).toMatchObject({ live: false, steps: { id: true, payout: false } });
    await refused(buyer, agency.offerId, 409, 'CREATOR_NOT_LIVE');
    await connectPayout(agency, agency.profileId);
    expect(await goLive(agency)).toMatchObject({ live: true, justOpened: false, steps: { approved: true, id: true, payout: true } });
    await expectShown(agency, ATLANTA, true);
    await send(agency, 'patch', '/creator/me/online', { online: true });
    const booked = await book(waiter, agency.offerId);
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const bookingId = booked.body.data.booking.id as string;
    await holdCard((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).paymentIntentId as string);

    await flip(atlantaId, false);
    expect(await row(agency.profileId)).toMatchObject({ status: 'APPROVED', marketOpen: false, online: false, availableUntil: null });
    expect((await goLive(agency)).live).toBe(false);
    await expectShown(agency, ATLANTA, false);
    await refused(buyer, agency.offerId, 409, 'CREATOR_NOT_LIVE');
    // The booking they already have goes on.
    await send(agency, 'post', `/bookings/${bookingId}/accept`);

    // Someone new waits. Messages go out in order, so once theirs is there nobody else is still to come.
    const late = await signUp('late');
    await send(late, 'patch', '/me', ATLANTA);
    await send(late, 'post', '/signup-area/waitlist', { place: 'Atlanta', consent: true });
    expect((await flip(atlantaId, true)).queued).toEqual({ clients: 1, creators: 0 });
    await until(async () => (await notices(late, 'signup.area_open')) > 0);
    for (const u of [waiter, agency, late]) expect(openMails(u, 'Atlanta'), u.email).toBe(1);
    expect(await notices(waiter, 'signup.area_open')).toBe(1);
    expect(await notices(agency, 'creator.market_open')).toBe(1);
    expect(await notices(agency, 'signup.area_open')).toBe(0);
    expect(pushesTo('ExponentPushToken[agency]', 'creator.market_open')).toBe(1);
    expect(await goLive(agency)).toMatchObject({ live: true, justOpened: false });
    await expectShown(agency, ATLANTA, true);
    await flip(atlantaId, false);
  });

  it('c. a personal code skips the review; without a code an admin decides, asks for more or declines', async () => {
    const queue = async () => (await send(boss, 'get', '/admin/verifications')).body;
    const decide = (m: TMaker, body: object, status = 200) => send(boss, 'post', `/admin/verifications/${m.profileId}/decision`, body, status);
    const before = (await queue()).meta.autoApprovedToday as number;

    const personal = await maker('personal', ATLANTA, await newCode('PERSONAL'));
    expect(await submit(personal)).toMatchObject({ status: 'APPROVED', featured: false });
    expect(await goLive(personal)).toMatchObject({ approvedBy: 'PERSONAL', live: false });
    expect((await queue()).meta.autoApprovedToday).toBe(before + 1);

    const plain = await maker('plain', ATLANTA, null);
    expect((await queue()).data).toEqual([]);
    expect((await submit(plain)).status).toBe('PENDING');
    let q = await queue();
    expect(q.data).toHaveLength(1);
    expect(q.data[0]).toMatchObject({ id: plain.profileId, city: 'Atlanta', cityOpen: false, idStatus: 'NONE', samples: 3 });
    expect(q.meta.autoApprovedToday).toBe(before + 1);

    await decide(plain, { decision: 'ASK_MORE' }, 400);
    await decide(plain, { decision: 'ASK_MORE', reason: 'Add a night photo' });
    expect((await queue()).data).toEqual([]);
    expect(await row(plain.profileId)).toMatchObject({ status: 'DRAFT', declineReason: 'Add a night photo', declinedAt: null });
    await until(async () => (await notices(plain, 'access.creator_ask_more')) === 1);
    expect((await submit(plain)).status).toBe('PENDING'); // no wait
    q = await queue();
    expect(q.data.map((x: { id: string }) => x.id)).toEqual([plain.profileId]);

    await decide(plain, { decision: 'REJECT', reason: 'Not a fit yet' });
    const again = await send(plain, 'post', '/creator/me/submit', undefined, 409);
    expect(again.body.code).toBe('REAPPLY_TOO_SOON');
    expect((await row(plain.profileId)).status).toBe('REJECTED');
    // Only submitted profiles can be decided.
    await decide(plain, { decision: 'APPROVE' }, 409);
    // After the wait it goes to the queue again, and an approval in a closed city does not make them live.
    await prisma.creatorProfile.update({ where: { id: plain.profileId }, data: { declinedAt: new Date(Date.now() - 31 * 24 * HOUR) } });
    expect((await submit(plain)).status).toBe('PENDING');
    await decide(plain, { decision: 'APPROVE' });
    expect(await goLive(plain)).toMatchObject({ status: 'APPROVED', approvedBy: 'REVIEW', live: false });
  });

  it('d. a client outside the markets waits and cannot book; picking Miami lets them in', async () => {
    const miami = await liveMaker('miami', MIAMI, await newCode('PERSONAL'));
    expect((await goLive(miami)).market).toEqual({ name: 'Miami-Dade', open: true });
    await expectShown(miami, MIAMI, true);

    const u = await signUp('outside');
    let me = (await send(u, 'get', '/auth/me')).body.data;
    expect(me.onboarding.needsArea).toBe(true);
    expect(me.signupArea).toMatchObject({ limited: true, allowed: false, needsPlace: true, creator: false, openAreas: ['Broward', 'Miami-Dade', 'Palm Beach'] });
    await send(u, 'patch', '/me', DENVER);
    const joined = (await send(u, 'post', '/signup-area/waitlist', { place: 'Denver', consent: true })).body.data;
    expect(joined).toMatchObject({ allowed: false, waiting: true });
    expect((await prisma.signupWaitlist.findUniqueOrThrow({ where: { userId: u.id } })).consentAt).toBeInstanceOf(Date);
    await refused(u, miami.offerId, 403, 'SIGNUP_AREA_CLOSED');

    await send(u, 'patch', '/me', MIAMI);
    me = (await send(u, 'get', '/auth/me')).body.data;
    expect(me.onboarding.needsArea).toBe(false);
    expect(me.signupArea).toMatchObject({ allowed: true, waiting: false });
    expect(await prisma.signupWaitlist.count({ where: { userId: u.id } })).toBe(0);
    const r = await book(u, miami.offerId);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  });

  it('e. an Atlanta creator books as a client from Miami, and stays an Atlanta creator', async () => {
    const miami = await liveMaker('miamitwo', MIAMI, await newCode('PERSONAL'));
    const both = await maker('traveller', ATLANTA, await newCode('AGENCY'), 'BOTH');
    await submit(both);
    const place = () => prisma.user.findUniqueOrThrow({ where: { id: both.id }, select: { lat: true, lng: true, homeCity: true, creator: { select: { city: true, marketOpen: true } } } });
    const before = await place();
    expect(before).toMatchObject({ homeCity: 'Atlanta', creator: { city: 'Atlanta', marketOpen: false } });

    await refused(both, miami.offerId, 403, 'SIGNUP_AREA_CLOSED');
    const point = { lat: ATLANTA.lat, lng: ATLANTA.lng };
    expect((await send(both, 'post', '/signup-area/check', point)).body.data).toMatchObject({ allowed: false, creator: true });
    await refused(both, miami.offerId, 403, 'SIGNUP_AREA_CLOSED');
    expect((await send(both, 'post', '/signup-area/check', { lat: 25.79, lng: -80.13 })).body.data).toMatchObject({ allowed: true, creator: true });
    const r = await book(both, miami.offerId);
    expect(r.status, JSON.stringify(r.body)).toBe(201);

    expect(await place()).toEqual(before);
    expect(await goLive(both)).toMatchObject({ live: false, market: { name: 'Atlanta', open: false } });
    await expectShown(both, ATLANTA, false);
  });

  it('f. losing payouts at Stripe takes a live creator offline and hides them', async () => {
    const m = await liveMaker('payout', MIAMI, await newCode('PERSONAL'));
    await send(m, 'patch', '/creator/me/online', { online: true });
    await expectShown(m, MIAMI, true);
    const acct = (await row(m.profileId)).payoutAccountRef as string;
    const lost = { id: acct, object: 'account', charges_enabled: true, payouts_enabled: false, details_submitted: true, capabilities: { transfers: 'active' } };
    expect((await stripeWebhook('account.updated', lost, { account: acct })).body.applied).toBe(true);

    expect(await row(m.profileId)).toMatchObject({ status: 'APPROVED', payoutReady: false, online: false, availableUntil: null });
    expect(await goLive(m)).toMatchObject({ live: false, justOpened: false, steps: { approved: true, id: true, payout: false } });
    await expectShown(m, MIAMI, false);
    await refused(buyer, m.offerId, 409, 'CREATOR_NOT_LIVE');
    expect((await send(m, 'patch', '/creator/me/online', { online: true }, 403)).body.code).toBe('CREATOR_NOT_LIVE');
    await until(() => mails.some((x) => x.to === m.email && x.subject === 'Your payouts need attention'));
    // Stripe says it again: nothing changes and nobody is told twice.
    expect((await stripeWebhook('account.updated', lost, { account: acct })).body.applied).toBe(false);
    expect(await notices(m, 'payout.action_needed')).toBe(1);

    expect((await stripeWebhook('account.updated', { ...lost, payouts_enabled: true }, { account: acct })).body.applied).toBe(true);
    await expectShown(m, MIAMI, true);
    expect((await row(m.profileId)).online).toBe(false); // they switch it on themselves
  });

  it('g. admin sees counts, the waiting list and its export; nobody else does', async () => {
    const boston = (await send(boss, 'post', '/admin/cities', { name: 'Boston', label: 'Greater Boston', region: 'MA', country: 'US', lat: 42.36, lng: -71.06, signupRadiusMi: 25 }, 201)).body.data;
    const at = { lat: 42.36, lng: -71.06, homeCity: 'Boston' };
    const approved = await maker('bostona', at, await newCode('PERSONAL'));
    await submit(approved);
    const quiet = await maker('bostonb', at, await newCode('PERSONAL'));
    await submit(quiet);
    expect((await send(quiet, 'patch', '/creator/me/notify-on-open', { on: false })).body.data.notifyOnOpen).toBe(false);
    const pending = await maker('bostonc', at, null);
    await submit(pending);

    const waits = async (tag: string, place: string) => {
      const u = await signUp(tag);
      await send(u, 'post', '/signup-area/waitlist', { place, consent: true });
      return u;
    };
    const one = await waits('waitone', 'greater boston');
    const two = await waits('waittwo', 'Boston');
    const formula = await waits('formula', '=1+1');

    const cities = (await send(boss, 'get', '/admin/cities')).body.data as { id: string }[];
    expect(cities.find((c) => c.id === boston.id)).toMatchObject({
      label: 'Greater Boston', region: 'MA', signupOpen: false, waiting: 2, approvedCreators: 2, creatorsInReview: 1, creatorsToAsk: 1,
    });

    const list = await send(boss, 'get', `/admin/signup-area/waiting?city=${boston.id}`);
    expect(list.body.data.total).toBe(2);
    expect(list.body.data.rows.map((w: { userId: string; email: string }) => [w.userId, w.email])).toEqual([[one.id, one.email], [two.id, two.email]]);
    const paged = await send(boss, 'get', `/admin/signup-area/waiting?city=${boston.id}&page=2&limit=1`);
    expect(paged.body.data).toMatchObject({ total: 2, rows: [{ userId: two.id, place: 'Boston' }] });
    const all = await send(boss, 'get', '/admin/signup-area/waiting');
    expect(all.body.data.rows.map((w: { userId: string }) => w.userId)).toContain(formula.id);

    const csv = await send(boss, 'get', `/admin/signup-area/waiting.csv?city=${boston.id}`);
    expect(csv.headers['content-type']).toContain('text/csv');
    const lines = csv.text.trim().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('userId,place,email,createdAt');
    expect(lines[1]).toContain(`"${one.id}","greater boston","${one.email}"`);
    expect((await send(boss, 'get', '/admin/signup-area/waiting.csv')).text).toContain(`"${formula.id}","'=1+1"`);
    const log = await prisma.auditLog.findMany({ where: { action: 'WAITLIST_EXPORT' }, orderBy: { at: 'asc' } });
    expect(log.map((l) => l.target)).toEqual([`city:${boston.id}`, 'signup-waitlist']);
    expect(JSON.stringify(log)).not.toContain('@e2e.test');

    // "Email this city" only works for a city that is On.
    await send(boss, 'post', `/admin/cities/${boston.id}/notify-waitlist`, undefined, 409);

    // Support staff log in as admins with a smaller role.
    const support = await admin();
    await prisma.adminUser.update({ where: { email: support.email }, data: { role: 'SUPPORT' } });
    const paths: ['get' | 'post' | 'patch', string][] = [
      ['get', '/admin/cities'], ['post', '/admin/cities'], ['patch', `/admin/cities/${boston.id}`], ['post', `/admin/cities/${boston.id}/notify-waitlist`],
      ['get', '/admin/signup-area'], ['get', '/admin/signup-area/waiting'], ['get', '/admin/signup-area/waiting.csv'],
    ];
    for (const [method, url] of paths) {
      expect((await api()[method](`${V1}${url}`)).status, `${method} ${url} without a login`).toBe(401);
      for (const who of [one, approved, support]) {
        const r = await send(who, method, url, method === 'get' ? undefined : { signupOpen: true }, 403);
        expect(JSON.stringify(r.body)).not.toContain('@e2e.test');
      }
    }
    expect((await prisma.city.findUniqueOrThrow({ where: { id: boston.id } })).signupOpen).toBe(false);
  });
});
