import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

// Staff reject a meetup that waits for approval: the host learns why, once, and can send it again.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, notify: vi.fn() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: h.notify }));
vi.mock('../src/lib/email', () => ({ sendEmail: vi.fn().mockResolvedValue(true) }));
vi.mock('../src/lib/plus', async (real) => ({ ...(await real<object>()), isPlus: vi.fn(async () => true) }));

import app from '../src/app';
import { clearBusinessRuleCache } from '../src/lib/businessRules';

const inH = (n: number) => new Date(Date.now() + n * 3_600_000);
const call = (who: string, method: 'get' | 'patch' | 'put', path: string, body?: object) => {
  const r = request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${jwt.sign({ id: who, mfa: 1000 }, 'test-secret')}`);
  return body ? r.send(body) : r;
};
const REASON = 'The place is a private home. Choose a public spot';
const decide = (body: object, who = 'admin') => call(who, 'patch', '/admin/meetups/m1/approval', body);
const reject = (reason: string | undefined = REASON) => decide({ approved: false, reason });
const told = (type: string) => h.notify.mock.calls.filter((c) => c[1] === type);
const actions = () => h.db.auditLog.rows.map((a: any) => a.action);
const listed = async (state: string) => (await call('admin', 'get', `/admin/meetups?state=${state}`)).body.data.map((m: any) => m.id);
const mine = async () => (await call('host', 'get', '/meetups/mine')).body.data[0];

beforeEach(async () => {
  const db: any = makeDb();
  db.adminUser = table('adminUser');
  db.meetup = table('meetup', () => ({ cancelledAt: null, reminderAt: null, changedAt: null }), { rsvps: (m) => db.meetupRsvp.rows.filter((r: any) => r.meetupId === m.id) });
  const one = db.meetup.findUnique.bind(db.meetup);
  db.meetup.findUnique = async (q: any) => {
    const m = await one(q);
    return m && q.select?.rsvps ? { ...m, host: { handle: 'maya', displayName: 'Maya Torres', avatarUrl: null }, rsvps: [] } : m;
  };
  h.db = db;
  h.notify.mockReset().mockResolvedValue(null);
  clearBusinessRuleCache();
  for (const [key, value] of Object.entries({ MEETUP_CAPACITY_MIN: 2, MEETUP_CAPACITY_MAX: 100, SIGNUP_AREA_LIMIT: false })) await db.businessRule.create({ data: { key, value } });
  for (const [id, role] of [['admin', 'ADMIN'], ['helper', 'ADMIN'], ['host', 'CREATOR'], ['ann', 'CLIENT']]) {
    await db.user.create({ data: { id, role, email: `${id}@x.test`, idStatus: 'VERIFIED', blueCheck: true } });
  }
  await db.adminUser.create({ data: { id: 'a1', email: 'admin@x.test', role: 'ADMIN', totpEnabledAt: new Date(1000) } });
  await db.adminUser.create({ data: { id: 'a2', email: 'helper@x.test', role: 'SUPPORT', totpEnabledAt: new Date(1000) } });
  await db.meetup.create({ data: { id: 'm1', hostId: 'host', title: 'Reel jam', description: null, placeText: 'My flat', lat: 25.8, lng: -80.2, approved: false, startsAt: inH(72), capacity: 9, priceCents: 0 } });
});

describe('rejecting a meetup that waits', () => {
  it('moves it out of the waiting list and tells the host why', async () => {
    const res = await reject();
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: 'm1', approved: false, cancelled: false });
    expect(await mine()).toMatchObject({ state: 'NOT_APPROVED', stateReason: REASON });
    expect(told('meetup.rejected').map((c) => [c[0], c[2], c[3].body])).toEqual([
      ['host', { meetupId: 'm1' }, `Makora did not approve Reel jam. Reason: ${REASON}. Change it and we look again.`],
    ]);
    expect(h.db.auditLog.rows).toMatchObject([{ adminId: 'a1', action: 'MEETUP_REJECT', target: 'meetup:m1', meta: { reason: REASON } }]);
    expect(await listed('WAITING')).toEqual([]);
    expect(await listed('NOT_APPROVED')).toEqual(['m1']);
    const all = await call('admin', 'get', '/admin/meetups');
    expect(all.body.data[0]).toMatchObject({ rejected: true, rejectReason: REASON });
    expect((await call('admin', 'get', '/admin/meetups?approved=false')).body.meta.total).toBe(0);
  });

  it('needs a reason of at most 300 characters', async () => {
    for (const body of [{ approved: false }, { approved: false, reason: '   ' }, { approved: false, reason: 'x'.repeat(301) }]) {
      expect((await decide(body)).status).toBe(400);
    }
    expect(await mine()).toMatchObject({ state: 'WAITING' });
    expect(actions()).toEqual([]);
    expect(h.notify).not.toHaveBeenCalled();
    expect((await reject('x'.repeat(300))).status).toBe(200);
  });

  it('pressing twice, also at the same moment, tells and logs once', async () => {
    await Promise.all([reject(), reject()]);
    expect((await reject()).status).toBe(200);
    expect(told('meetup.rejected')).toHaveLength(1);
    expect(actions()).toEqual(['MEETUP_REJECT']);
  });

  it('only admins may do it', async () => {
    for (const who of ['host', 'ann', 'helper']) expect((await decide({ approved: false, reason: REASON }, who)).status).toBe(403);
    expect(await mine()).toMatchObject({ state: 'WAITING' });
    expect(actions()).toEqual([]);
  });

  it('nobody but the host and staff sees it', async () => {
    await reject();
    expect((await call('ann', 'get', '/meetups/m1')).status).toBe(404);
    expect((await call('ann', 'put', '/meetups/m1/rsvp')).status).toBe(404);
    expect((await call('ann', 'get', '/meetups/mine')).body.data).toEqual([]);
    expect((await call('host', 'get', '/meetups/m1')).body.data).toMatchObject({ state: 'NOT_APPROVED', stateReason: REASON });
  });
});

describe('after a rejection', () => {
  it.each([{ placeText: 'Wynwood Walls' }, { priceCents: 0, capacity: 5 }])('a change by the host sends it again: %o', async (patch) => {
    await reject();
    expect((await call('host', 'patch', '/meetups/m1', patch)).status).toBe(200);
    expect(await mine()).toMatchObject({ state: 'WAITING', stateReason: null });
    expect(await listed('WAITING')).toEqual(['m1']);
    expect(await listed('NOT_APPROVED')).toEqual([]);
    // It can be rejected again, with a new notice.
    await reject('Still not public');
    expect(told('meetup.rejected')).toHaveLength(2);
    expect(await mine()).toMatchObject({ state: 'NOT_APPROVED', stateReason: 'Still not public' });
  });

  it('saving the same values does not send it again', async () => {
    await reject();
    await call('host', 'patch', '/meetups/m1', { title: 'Reel jam' });
    expect(await mine()).toMatchObject({ state: 'NOT_APPROVED' });
  });

  it('it can still be approved', async () => {
    await reject();
    expect((await decide({ approved: true })).body.data).toMatchObject({ approved: true });
    expect(await mine()).toMatchObject({ state: 'APPROVED', stateReason: null });
    expect(told('meetup.approved')).toHaveLength(1);
    expect(await listed('NOT_APPROVED')).toEqual([]);
    expect(await listed('APPROVED')).toEqual(['m1']);
  });

  it('taking back an approval without seats needs a reason too', async () => {
    await decide({ approved: true });
    expect((await decide({ approved: false })).status).toBe(400);
    expect(await mine()).toMatchObject({ state: 'APPROVED' });
    await reject();
    expect(await listed('NOT_APPROVED')).toEqual(['m1']);
    expect(told('meetup.rejected')).toHaveLength(0);
    expect(told('meetup.approval_withdrawn')).toHaveLength(1);
  });
});
