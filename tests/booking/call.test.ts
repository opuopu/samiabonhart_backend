import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, seed, table } from './fakes';

// ADR-0023: in-app calls. Daily is faked at fetch, nothing leaves this machine.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any };
});
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import app from '../../src/app';
import { BUSINESS_RULE_DEFAULTS } from '../../src/lib/businessRuleKeys';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { logger } from '../../src/lib/logger';
import { notify } from '../../src/lib/notify';
import { runCallReminders } from '../../src/jobs/callJobs';
import { callWindow, joinCall, roomNameOf } from '../../src/modules/Booking/booking.call';
import { BOOKING_RULE_DEFAULTS } from '../../src/modules/Booking/booking.constant';
import { deliver, getBooking, listBookings, markClientNoShow } from '../../src/modules/Booking/booking.service';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';
const KEY = 'daily-secret-key';
const START = new Date('2030-01-10T12:00:00.000Z');
const at = (min: number, ms = 0) => new Date(START.getTime() + min * 60_000 + ms);
const sec = (d: Date) => d.getTime() / 1000;

type TCall = { method: string; path: string; body: any; auth: string; signal: unknown };
let calls: TCall[];
let rooms: Map<string, any>;
/** Set to fake an answer for one path. */
let override: ((c: TCall) => Response | undefined) | null;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

beforeEach(async () => {
  vi.mocked(notify).mockClear();
  h.db = makeDb();
  h.db.block = table('block');
  clearBusinessRuleCache();
  await seed(h.db);
  Object.assign(h.db.user.rows.find((u: any) => u.id === CLIENT), { role: 'CLIENT', displayName: 'Cleo' });
  Object.assign(h.db.user.rows.find((u: any) => u.id === CREATOR), { role: 'BOTH', displayName: 'User name' });
  h.db.creatorProfile.rows[0].displayName = 'Kim Studio';
  calls = [];
  rooms = new Map();
  override = null;
  vi.stubEnv('DAILY_API_KEY', KEY);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    const c = { method: init.method, path: url.replace('https://api.daily.co/v1', ''), body: init.body ? JSON.parse(init.body) : null, auth: init.headers.Authorization, signal: init.signal };
    calls.push(c);
    const forced = override?.(c);
    if (forced) return forced;
    if (c.path === '/rooms') {
      if (rooms.has(c.body.name)) return reply(400, { error: 'invalid-request-error', info: 'a room with that name already exists' });
      rooms.set(c.body.name, c.body);
      return reply(200, { name: c.body.name, url: `https://makora.daily.co/${c.body.name}` });
    }
    if (c.path.startsWith('/rooms/')) {
      const name = c.path.slice('/rooms/'.length);
      return rooms.has(name) ? reply(200, { name, url: `https://makora.daily.co/${name}` }) : reply(404, { error: 'not-found' });
    }
    return reply(200, { token: `tok-${c.body.properties.user_id}` });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const add = (over: object = {}) =>
  h.db.booking.create({ data: { id: 'b1', clientId: CLIENT, creatorId: 'creator-1', offerId: 'offer-1', offerTitle: 'Chat', durationMin: 30, format: 'VIDEO', status: 'ACCEPTED', startsAt: START, createdAt: at(-5000), acceptedAt: at(-4000), priceCents: 6000, currency: 'usd', sessionCode: '1234', chatOfferId: null, ...over } });
const tokens = () => calls.filter((c) => c.path === '/meeting-tokens').map((c) => c.body.properties);
const code = (p: Promise<unknown>) => p.then(() => 200, (e) => e.statusCode);

describe('joining', () => {
  it.each([
    [CLIENT, 'Cleo'],
    [CREATOR, 'Kim Studio'],
  ])('%s gets a private room and a personal token', async (id, name) => {
    const b = await add();
    const room = roomNameOf(b);
    expect(await joinCall(id, 'b1', START)).toEqual({ roomUrl: `https://makora.daily.co/${room}`, token: `tok-${id}`, audioOnly: false, endsAt: at(45) });
    const [nbf, exp] = [sec(at(-10)), sec(at(45))];
    expect(calls[0].body).toEqual({
      name: room,
      privacy: 'private',
      properties: { nbf, exp, max_participants: 2, enforce_unique_user_ids: true, eject_at_room_exp: true, enable_chat: false, enable_recording: null, start_video_off: false },
    });
    expect(tokens()).toEqual([{ room_name: room, user_id: id, user_name: name, nbf, exp, eject_at_token_exp: true, is_owner: false }]);
    expect(calls.every((c) => c.auth === `Bearer ${KEY}` && c.signal instanceof AbortSignal)).toBe(true);
    expect(room).not.toContain('b1');
  });

  it('an audio token cannot send video', async () => {
    await add({ format: 'AUDIO' });
    expect((await joinCall(CLIENT, 'b1', START)).audioOnly).toBe(true);
    expect(calls[0].body.properties.start_video_off).toBe(true);
    expect(tokens()[0].permissions).toEqual({ canSend: ['audio'] });
  });

  it('both at the same moment share one room', async () => {
    await add();
    const [a, b] = await Promise.all([joinCall(CLIENT, 'b1', START), joinCall(CREATOR, 'b1', START)]);
    expect(a.roomUrl).toBe(b.roomUrl);
    expect(a.token).not.toBe(b.token);
    expect(rooms.size).toBe(1);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });

  it('a moved booking gets a new room', async () => {
    await add();
    const first = await joinCall(CLIENT, 'b1', START);
    h.db.booking.rows[0].startsAt = at(60);
    expect((await joinCall(CLIENT, 'b1', at(60))).roomUrl).not.toBe(first.roomUrl);
  });

  it('changes nothing on the booking and writes no money lines', async () => {
    await add();
    const before = { ...h.db.booking.rows[0] };
    await joinCall(CREATOR, 'b1', START);
    expect(h.db.booking.rows[0]).toEqual(before);
    expect(h.db.ledgerEntry.rows).toHaveLength(0);
  });

  it('keeps the first join of each side in the history', async () => {
    await add();
    await joinCall(CREATOR, 'b1', START);
    await joinCall(CREATOR, 'b1', at(5));
    await joinCall(CLIENT, 'b1', at(6));
    expect(h.db.bookingEvent.rows.map((e: any) => [e.actorId, e.from, e.to, e.meta])).toEqual(
      [CREATOR, CLIENT].map((id) => [id, 'ACCEPTED', 'ACCEPTED', { callJoin: START.toISOString() }]),
    );
  });
});

describe('refused', () => {
  afterEach(() => expect(tokens()).toHaveLength(0));

  it('404 for a stranger, before the key, the block, the status or the time', async () => {
    await add({ status: 'RELEASED', format: 'IN_PERSON' });
    vi.stubEnv('DAILY_API_KEY', '');
    expect(await code(joinCall('stranger', 'b1', at(-500)))).toBe(404);
    expect(await code(joinCall(CLIENT, 'nope', START))).toBe(404);
  });

  it('404 for a creator when the card hold was never confirmed', async () => {
    await add({ status: 'REQUESTED', acceptedAt: null, paymentIntentId: 'pi_1' });
    expect(await code(joinCall(CREATOR, 'b1', START))).toBe(404);
    expect(await code(joinCall(CLIENT, 'b1', START))).toBe(409);
  });

  it.each([[CLIENT, CREATOR], [CREATOR, CLIENT]])('403 for both sides when %s blocked %s', async (blockerId, blockedId) => {
    await add();
    await h.db.block.create({ data: { blockerId, blockedId } });
    expect(await code(joinCall(CLIENT, 'b1', START))).toBe(403);
    expect(await code(joinCall(CREATOR, 'b1', START))).toBe(403);
  });

  it.each(['REQUESTED', 'DECLINED', 'EXPIRED', 'TAKEN', 'CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR', 'DELIVERED', 'DISPUTED', 'RELEASED', 'REFUNDED'])('409 when the booking is %s', async (status) => {
    await add({ status });
    expect(await code(joinCall(CLIENT, 'b1', START))).toBe(409);
  });

  it('409 for an in-person booking', async () => {
    await add({ format: 'IN_PERSON' });
    await expect(joinCall(CLIENT, 'b1', START)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('in person') });
  });

  it('409 too early and too late, with a clear message', async () => {
    await add();
    await expect(joinCall(CLIENT, 'b1', at(-10, -1))).rejects.toMatchObject({ statusCode: 409, message: 'The call opens 10 minutes before the start' });
    await expect(joinCall(CLIENT, 'b1', at(45))).rejects.toMatchObject({ statusCode: 409, message: 'This call has ended' });
  });

  it('503 without a key', async () => {
    await add();
    vi.stubEnv('DAILY_API_KEY', '');
    expect(await code(joinCall(CLIENT, 'b1', START))).toBe(503);
    expect(calls).toHaveLength(0);
  });
});

describe('time window', () => {
  it.each(['ACCEPTED', 'ON_THE_WAY', 'STARTED'])('open on the first and the last moment while %s', async (status) => {
    await add({ status });
    expect(await code(joinCall(CLIENT, 'b1', at(-10)))).toBe(200);
    expect(await code(joinCall(CLIENT, 'b1', at(45, -1)))).toBe(200);
  });

  it('follows the admin rules, and the defaults match', async () => {
    expect(BUSINESS_RULE_DEFAULTS.CALL_OPEN_BEFORE_MIN.value).toBe(BOOKING_RULE_DEFAULTS.CALL_OPEN_BEFORE_MIN);
    expect(BUSINESS_RULE_DEFAULTS.CALL_GRACE_AFTER_MIN.value).toBe(BOOKING_RULE_DEFAULTS.CALL_GRACE_AFTER_MIN);
    await h.db.businessRule.create({ data: { key: 'CALL_OPEN_BEFORE_MIN', value: 20 } });
    await h.db.businessRule.create({ data: { key: 'CALL_GRACE_AFTER_MIN', value: 5 } });
    await add();
    expect(await code(joinCall(CLIENT, 'b1', at(-20)))).toBe(200);
    expect(await code(joinCall(CLIENT, 'b1', at(35)))).toBe(409);
  });

  it('pure window', () => {
    const b = { format: 'AUDIO', status: 'STARTED', startsAt: START, durationMin: 60 } as const;
    expect(callWindow(b, 10, 15)).toEqual({ opensAt: at(-10), closesAt: at(75), audioOnly: true });
    expect(callWindow({ ...b, format: 'IN_PERSON' }, 10, 15)).toBeNull();
    expect(callWindow({ ...b, status: 'RELEASED' }, 10, 15)).toBeNull();
  });
});

describe('Daily fails', () => {
  it.each([
    ['room refused', (c: TCall) => (c.path === '/rooms' ? reply(500, {}) : undefined)],
    ['bad key', () => reply(401, { error: 'authentication-error' })],
    ['400 and no such room', (c: TCall) => (c.path === '/rooms' ? reply(400, { error: 'invalid-request-error' }) : undefined)],
    ['token refused', (c: TCall) => (c.path === '/meeting-tokens' ? reply(400, {}) : undefined)],
    ['no token in the answer', (c: TCall) => (c.path === '/meeting-tokens' ? reply(200, {}) : undefined)],
    ['not JSON', () => new Response('<html>', { status: 200 })],
    ['no answer in time', () => { throw new DOMException('timed out', 'TimeoutError'); }],
  ])('502 with a plain message: %s', async (_name, fake) => {
    const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    await add();
    override = fake;
    await expect(joinCall(CLIENT, 'b1', START)).rejects.toMatchObject({ statusCode: 502, message: 'Could not open the call. Try again.' });
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/daily-secret-key|tok-/);
  });
});

describe('booking view', () => {
  it('has `call` for both sides, in the booking and in the list', async () => {
    await add({ format: 'AUDIO' });
    const call = { opensAt: at(-10), closesAt: at(45), audioOnly: true };
    expect((await getBooking(CLIENT, 'b1')).call).toEqual(call);
    expect((await getBooking(CREATOR, 'b1')).call).toEqual(call);
    expect((await listBookings(CLIENT, 'client')).data[0].call).toEqual(call);
    expect((await listBookings(CREATOR, 'creator')).data[0].call).toEqual(call);
  });

  it.each([{ format: 'IN_PERSON' }, { status: 'REQUESTED' }, { status: 'RELEASED' }])('is null for %o', async (over) => {
    await add(over);
    expect((await getBooking(CLIENT, 'b1')).call).toBeNull();
  });
});

describe('POST /bookings/:id/call/join', () => {
  const join = (id: string) => request(app).post('/api/v1/bookings/b1/call/join').set({ Authorization: `Bearer ${jwt.sign({ id }, 'test-secret')}` });

  it('needs a login, hides the booking from strangers, and is never cached', async () => {
    await add({ startsAt: new Date() });
    expect((await request(app).post('/api/v1/bookings/b1/call/join')).status).toBe(401);
    await h.db.user.create({ data: { id: 'stranger', email: 's@x.io', role: 'CLIENT' } });
    expect((await join('stranger')).status).toBe(404);
    for (const id of [CLIENT, CREATOR]) {
      const r = await join(id);
      expect(r.status).toBe(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(Object.keys(r.body.data).sort()).toEqual(['audioOnly', 'endsAt', 'roomUrl', 'token']);
      expect(JSON.stringify(r.body)).not.toContain(KEY);
    }
  });
});

describe('telling people about the call', () => {
  const told = () => vi.mocked(notify).mock.calls.map(([id, type, , o]) => [id, type, o.title]);

  it('the first one in calls the other side once, with no token or room in the message', async () => {
    await add();
    await joinCall(CREATOR, 'b1', START);
    await joinCall(CREATOR, 'b1', at(2));
    expect(told()).toEqual([[CLIENT, 'booking.call_joined', 'Kim Studio is in the call']]);
    expect(vi.mocked(notify).mock.calls[0][3]).toMatchObject({ urgent: true, email: false, expiresAt: at(45) });
    expect(JSON.stringify(vi.mocked(notify).mock.calls)).not.toMatch(/tok-|daily\.co/);
    await joinCall(CLIENT, 'b1', at(3));
    expect(told()).toHaveLength(1);
  });

  it('says "Your client" when the client has no name', async () => {
    h.db.user.rows.find((u: any) => u.id === CLIENT).displayName = null;
    await add();
    await joinCall(CLIENT, 'b1', START);
    expect(told()).toEqual([[CREATOR, 'booking.call_joined', 'Your client is in the call']]);
  });

  it('a failed message does not stop the call, and a refused join tells nobody', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    await add();
    expect(await code(joinCall(CLIENT, 'b1', at(-11)))).toBe(409);
    expect(await code(joinCall('stranger', 'b1', START))).toBe(404);
    expect(told()).toHaveLength(0);
    vi.mocked(notify).mockRejectedValueOnce(new Error('down'));
    expect(await code(joinCall(CLIENT, 'b1', START))).toBe(200);
  });

  it('reminds both when the call opens, once, and again after a move', async () => {
    await add({ format: 'AUDIO' });
    expect(await runCallReminders(at(-11))).toBe(0);
    expect(await runCallReminders(at(-10))).toBe(2);
    expect(await runCallReminders(at(-9))).toBe(0);
    expect(told()).toEqual([CLIENT, CREATOR].map((id) => [id, 'booking.call_opens', 'Your audio call is open']));
    expect(vi.mocked(notify).mock.calls[0][3].body).toBe('It starts in 10 minutes. Join from your booking.');
    h.db.booking.rows[0].startsAt = at(60);
    expect(await runCallReminders(at(55))).toBe(2);
  });

  it('does not remind someone who is already in', async () => {
    await add();
    await joinCall(CREATOR, 'b1', at(-10));
    vi.mocked(notify).mockClear();
    expect(await runCallReminders(at(-9))).toBe(1);
    expect(told()).toEqual([[CLIENT, 'booking.call_opens', 'Your video call is open']]);
  });

  it.each([{ format: 'IN_PERSON' }, { status: 'REQUESTED' }, { status: 'CANCELLED_BY_CLIENT' }, { startsAt: at(-30) }])('no reminder for %o', async (over) => {
    await add(over);
    expect(await runCallReminders(at(-5))).toBe(0);
  });
});

describe('client no-show on a call', () => {
  const HERE = { atPlace: true };
  const mark = () => markClientNoShow(CREATOR, 'b1', HERE, at(20));
  const untouched = () => {
    expect(h.db.booking.rows[0].status).toBe('ACCEPTED');
    expect(h.db.ledgerEntry.rows).toHaveLength(0);
  };

  it.each(['VIDEO', 'AUDIO'])('%s: refused when the creator never joined', async (format) => {
    await add({ format });
    await expect(mark()).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Join the call first') });
    untouched();
  });

  it('refused when the client joined too', async () => {
    await add();
    await joinCall(CREATOR, 'b1', START);
    await joinCall(CLIENT, 'b1', at(10));
    await expect(mark()).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('client joined') });
    untouched();
  });

  it('a join that failed is not proof', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    await add();
    override = () => reply(500, {});
    expect(await code(joinCall(CREATOR, 'b1', START))).toBe(502);
    expect(await code(mark())).toBe(409);
    untouched();
  });

  it('a join before the booking was moved is not proof', async () => {
    await add({ startsAt: at(-60) });
    await joinCall(CREATOR, 'b1', at(-60));
    h.db.booking.rows[0].startsAt = START;
    expect(await code(mark())).toBe(409);
    untouched();
  });

  it('accepted when only the creator joined', async () => {
    await add({ platformFeeCents: 600, creatorCents: 5400 });
    await h.db.ledgerEntry.create({ data: { bookingId: 'b1', kind: 'CHARGE', amountCents: 6000, idempotencyKey: 'b1:charge' } });
    await joinCall(CREATOR, 'b1', START);
    expect(await mark()).toEqual({ priceCents: 6000, feeCents: 600, payoutCents: 5400 });
    expect(h.db.booking.rows[0]).toMatchObject({ status: 'CANCELLED_BY_CLIENT', cancelTier: 'NO_SHOW' });
  });
});

describe('finishing a call session', () => {
  it.each(['VIDEO', 'AUDIO'])('%s can be delivered without a file', async (format) => {
    await add({ format, status: 'STARTED', startedAt: START });
    await deliver(CREATOR, 'b1', {}, at(30));
    expect(h.db.booking.rows[0].status).toBe('DELIVERED');
  });

  it('a meeting still needs a file', async () => {
    await add({ format: 'IN_PERSON', status: 'STARTED', startedAt: START });
    expect(await code(deliver(CREATOR, 'b1', {}, at(30)))).toBe(400);
    expect(h.db.booking.rows[0].status).toBe('STARTED');
  });

  it('only the creator of the booking can deliver', async () => {
    await add({ status: 'STARTED', startedAt: START });
    expect(await code(deliver(CLIENT, 'b1', {}, at(30)))).toBeGreaterThanOrEqual(403);
    expect(h.db.booking.rows[0].status).toBe('STARTED');
  });
});
