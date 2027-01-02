import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

// The host's own list and the state of each meetup. Nobody else may see a meetup that is not approved.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, plus: new Set<string>() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/lib/email', () => ({ sendEmail: vi.fn().mockResolvedValue(true) }));
vi.mock('../src/lib/plus', async (real) => ({ ...(await real<object>()), isPlus: vi.fn(async (id: string) => h.plus.has(id)) }));

import app from '../src/app';
import { clearBusinessRuleCache } from '../src/lib/businessRules';

const inH = (n: number) => new Date(Date.now() + n * 3_600_000);
const call = (method: 'get' | 'patch' | 'delete' | 'put', path: string, who: string, body?: object) =>
  request(app)[method](`/api/v1/meetups${path}`).set('Authorization', `Bearer ${jwt.sign({ id: who }, 'test-secret')}`).send(body);
const add = (id: string, over: object = {}) =>
  h.db.meetup.create({
    data: { id, hostId: 'host', title: `Walk ${id}`, description: null, placeText: 'Wynwood Walls', lat: 25.8, lng: -80.2, approved: false, startsAt: inH(48), capacity: 5, priceCents: 0, ...over },
  });
const decide = (id: string, action: string, reason?: string) => h.db.auditLog.create({ data: { adminId: 'a1', action, target: `meetup:${id}`, meta: reason ? { reason } : null } });

beforeEach(async () => {
  const db: any = makeDb();
  const rsvps = table('meetupRsvp', () => ({ paymentStatus: 'FREE', amountCents: 0, paymentIntentId: null, changedAt: null }));
  const find = rsvps.findUnique.bind(rsvps);
  rsvps.findUnique = ({ where }: any) => find({ where: where.meetupId_userId ?? where });
  db.meetupRsvp = rsvps;
  const meetups = table('meetup', () => ({ cancelledAt: null, reminderAt: null, changedAt: null }));
  const one = meetups.findUnique.bind(meetups);
  // The detail reads the host and the seats with the meetup.
  meetups.findUnique = async (q: any) => {
    const m = await one(q);
    return m && q.select?.rsvps
      ? { ...m, host: { handle: 'maya', displayName: 'Maya Torres', avatarUrl: null }, rsvps: rsvps.rows.filter((r: any) => r.meetupId === m.id).map((r: any) => ({ ...r, user: { id: r.userId } })) }
      : m;
  };
  db.meetup = meetups;
  h.db = db;
  h.plus = new Set(['host', 'ann']);
  clearBusinessRuleCache();
  for (const [key, value] of Object.entries({ MEETUP_CAPACITY_MIN: 2, MEETUP_CAPACITY_MAX: 100, MEETUP_CHAT_OPEN_DAYS: 7, SIGNUP_AREA_LIMIT: false })) await db.businessRule.create({ data: { key, value } });
  await db.user.create({ data: { id: 'host', role: 'CREATOR', idStatus: 'VERIFIED', blueCheck: true } });
  await db.user.create({ data: { id: 'ann', role: 'CLIENT', idStatus: 'VERIFIED', blueCheck: true } });
  await db.user.create({ data: { id: 'ben', role: 'CLIENT', idStatus: 'VERIFIED', blueCheck: true } });
});

describe('GET /meetups/mine', () => {
  it('lists only my own, each with its state and the reason', async () => {
    await add('wait');
    await add('open', { approved: true });
    await add('no');
    await decide('no', 'MEETUP_REJECT', 'Add a public place');
    await add('off', { approved: true, cancelledAt: new Date() });
    await decide('off', 'MEETUP_CANCEL', 'Unsafe spot');
    await add('old', { approved: true, startsAt: inH(-5) });
    await add('other', { hostId: 'ann' });
    await h.db.meetupRsvp.create({ data: { meetupId: 'open', userId: 'ann' } });
    await h.db.meetupRsvp.create({ data: { meetupId: 'open', userId: 'ben', paymentStatus: 'PENDING' } });
    const res = await call('get', '/mine', 'host');
    expect(res.status).toBe(200);
    const by = Object.fromEntries(res.body.data.map((m: any) => [m.id, [m.state, m.stateReason, m.going]]));
    expect(by).toEqual({
      wait: ['WAITING', null, 0], open: ['APPROVED', null, 1], no: ['NOT_APPROVED', 'Add a public place', 0],
      off: ['CANCELLED', 'Unsafe spot', 0], old: ['PAST', null, 0],
    });
    expect((await call('get', '/mine', 'ben')).body.data).toEqual([]);
    expect((await request(app).get('/api/v1/meetups/mine')).status).toBe(401);
  });
});

describe('a meetup that waits for approval', () => {
  it('opens for the host, also without Plus, and for nobody else', async () => {
    await add('wait');
    h.plus.delete('host');
    expect((await call('get', '/wait', 'host')).body.data).toMatchObject({ id: 'wait', approved: false, state: 'WAITING' });
    expect((await call('get', '/wait', 'ann')).status).toBe(404);
    expect((await call('get', '/wait/chat', 'ann')).status).toBe(404);
    expect((await call('put', '/wait/rsvp', 'ann')).status).toBe(404);
    expect((await call('patch', '/wait', 'ann', { title: 'Mine now' })).status).toBe(404);
    expect((await call('delete', '/wait', 'ann')).status).toBe(404);
    // Without Plus one cannot even tell that it exists.
    expect((await call('get', '/wait', 'ben')).status).toBe(403);
    expect((await call('get', '/nothing', 'ben')).status).toBe(403);
  });

  it('can be changed and cancelled by the host', async () => {
    await add('wait');
    expect((await call('patch', '/wait', 'host', { title: 'Sunset walk' })).status).toBe(200);
    expect((await call('get', '/wait', 'host')).body.data).toMatchObject({ title: 'Sunset walk', state: 'WAITING' });
    expect((await call('delete', '/wait', 'host')).status).toBe(200);
    expect((await call('get', '/wait', 'host')).body.data.state).toBe('CANCELLED');
  });

  it('a guest of an approved one gets no state or reason', async () => {
    await add('open', { approved: true });
    const { data } = (await call('get', '/open', 'ann')).body;
    expect(data.id).toBe('open');
    expect(data).not.toHaveProperty('state');
    expect(data).not.toHaveProperty('stateReason');
  });

  it('not approved: a change sends it again, seats or price alone do not', async () => {
    await add('no');
    await decide('no', 'MEETUP_REJECT', 'Add a public place');
    await call('patch', '/no', 'host', { capacity: 8 });
    expect((await call('get', '/no', 'host')).body.data).toMatchObject({ state: 'NOT_APPROVED', stateReason: 'Add a public place' });
    await call('patch', '/no', 'host', { description: 'We meet at the gate' });
    expect((await call('get', '/no', 'host')).body.data).toMatchObject({ state: 'WAITING', stateReason: null });
  });
});
