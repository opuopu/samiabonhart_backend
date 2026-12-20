import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, makeProvider, table } from './booking/fakes';

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn(async () => null) }));
vi.mock('../src/lib/tell', () => ({ tell: vi.fn() }));

import app from '../src/app';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';

// Admin list and "cancel and refund everyone" for meetups and workshops (T-056).

const inH = (hrs: number) => new Date(Date.now() + hrs * 3_600_000);
const PRICE = 2000;
const token = (id: string) => jwt.sign({ id, mfa: 1000 }, 'test-secret');
const get = (path: string, as = 'admin') => request(app).get(`/api/v1/admin${path}`).set('Authorization', token(as));
const cancel = (path: string, as = 'admin') => request(app).post(`/api/v1/admin${path}/cancel`).set('Authorization', token(as));

let provider: ReturnType<typeof makeProvider>;
const refunds = () => provider.calls.filter((c) => c.name === 'refund').map((c) => c.args.paymentIntentId).sort();
const audits = () => h.db.auditLog.rows.map(({ adminId, action, target, meta }: any) => ({ adminId, action, target, meta }));

/** The shared table has no title search, sort, skip or relations, so this one adds them. */
function workshopTable() {
  const t = table('workshop', () => ({ cancelledAt: null, placeText: 'Studio', durationMin: 60, seats: 5, priceCents: PRICE, hostId: 'host' }));
  const base = t.findMany.bind(t);
  const search = async ({ where = {} }: any) => {
    const { title, ...rest } = where;
    const rows = await base({ where: rest });
    return title ? rows.filter((r: any) => r.title.toLowerCase().includes(title.contains.toLowerCase())) : rows;
  };
  return Object.assign(t, {
    async findMany({ where, skip = 0, take = 100, orderBy, select }: any) {
      const dir = orderBy?.[0]?.startsAt === 'asc' ? 1 : -1;
      const rows = (await search({ where })).sort((a: any, b: any) => dir * (a.startsAt - b.startsAt)).slice(skip, skip + take);
      const users = h.db.user.rows;
      const pick = (row: any, sel: any) => Object.fromEntries(Object.keys(sel).map((k) => [k, row[k]]));
      return rows.map((r: any) => ({ ...pick(r, select), host: pick(users.find((u: any) => u.id === r.hostId), select.host.select) }));
    },
    count: async ({ where }: any) => (await search({ where })).length,
  });
}

const EVENTS = [
  { kind: 'meetup', path: '/meetups/m1', action: 'MEETUP_CANCEL', target: 'meetup:m1', seats: 'meetupRsvp', fk: 'meetupId', id: 'm1' },
  { kind: 'workshop', path: '/workshops/w1', action: 'WORKSHOP_CANCEL', target: 'workshop:w1', seats: 'workshopEnrolment', fk: 'workshopId', id: 'w1' },
] as const;
type TEvent = (typeof EVENTS)[number];

/** u1 and u2 paid, u3 left late (money kept), u4 is free, u5 has not paid yet. */
async function seats(e: TEvent) {
  const add = (userId: string, paymentStatus: string, pi: string | null) =>
    h.db[e.seats].create({ data: { [e.fk]: e.id, userId, paymentStatus, paymentIntentId: pi, amountCents: pi ? PRICE : 0 } });
  await add('u1', 'PAID', 'pi_1');
  await add('u2', 'PAID', 'pi_2');
  await add('u3', 'REFUNDED', 'pi_3');
  await add('u4', 'FREE', null);
  await add('u5', 'PENDING', 'pi_5');
  for (const pi of ['pi_1', 'pi_2', 'pi_3']) {
    await h.db.ledgerEntry.create({ data: { kind: 'CHARGE', amountCents: PRICE, idempotencyKey: `${e.kind}:${e.id}:${pi}:charge` } });
  }
}

beforeEach(async () => {
  const db: any = makeDb();
  db.workshop = workshopTable();
  db.adminUser = table('adminUser');
  h.db = db;
  await db.user.create({ data: { id: 'admin', email: 'admin@x.test', role: 'ADMIN' } });
  await db.user.create({ data: { id: 'support', email: 'support@x.test', role: 'ADMIN' } });
  await db.user.create({ data: { id: 'host', email: 'host@x.test', role: 'CREATOR', displayName: 'Maya Host', handle: 'maya' } });
  await db.user.create({ data: { id: 'u1', email: 'u1@x.test', role: 'CLIENT' } });
  await db.adminUser.create({ data: { id: 'a1', email: 'admin@x.test', role: 'ADMIN', totpEnabledAt: new Date(1000) } });
  await db.adminUser.create({ data: { id: 'a2', email: 'support@x.test', role: 'SUPPORT', totpEnabledAt: new Date(1000) } });
  await db.meetup.create({ data: { id: 'm1', hostId: 'host', title: 'Reel jam', approved: true, startsAt: inH(72), capacity: 9, priceCents: PRICE } });
  await db.workshop.create({ data: { id: 'w1', title: 'Edit basics', startsAt: inH(72) } });
  provider = makeProvider();
  setPaymentProvider(provider);
});

describe('access', () => {
  it.each(['u1', 'host', 'support'])('%s gets 403 on list and cancel, and nothing changes', async (who) => {
    for (const p of ['/meetups', '/workshops']) expect((await get(p, who)).status, p).toBe(403);
    for (const e of EVENTS) expect((await cancel(e.path, who)).status, e.path).toBe(403);
    expect(h.db.meetup.rows[0].cancelledAt).toBeNull();
    expect(h.db.workshop.rows[0].cancelledAt).toBeNull();
    expect(provider.calls).toHaveLength(0);
  });
});

describe('GET /admin/workshops', () => {
  beforeEach(async () => {
    await h.db.workshop.create({ data: { id: 'w2', title: 'Lighting', startsAt: inH(24) } });
    await h.db.workshop.create({ data: { id: 'w3', title: 'Old edit class', startsAt: inH(-24) } });
    await h.db.workshop.create({ data: { id: 'w4', title: 'Called off', startsAt: inH(48), cancelledAt: new Date() } });
  });
  const ids = async (qs: string) => (await get(`/workshops${qs}`)).body.data.map((w: any) => w.id);

  it('pages', async () => {
    const one = await get('/workshops?limit=3');
    expect(one.body.meta).toMatchObject({ page: 1, limit: 3, total: 4, totalPage: 2 });
    expect(one.body.data.map((w: any) => w.id)).toEqual(['w1', 'w4', 'w2']);
    expect(await ids('?limit=3&page=2')).toEqual(['w3']);
  });

  it('filters by status and title', async () => {
    expect(await ids('?status=upcoming')).toEqual(['w2', 'w1']);
    expect(await ids('?status=past')).toEqual(['w3']);
    expect(await ids('?status=cancelled')).toEqual(['w4']);
    expect(await ids('?q=EDIT')).toEqual(['w1', 'w3']);
    expect(await ids('?q=edit&status=upcoming')).toEqual(['w1']);
  });

  it('shows host name and counts, and no private host or member data', async () => {
    await seats(EVENTS[1]);
    const res = await get('/workshops?q=basics');
    expect(res.body.data[0]).toMatchObject({
      status: 'UPCOMING', priceCents: PRICE, seats: 5, cancelledAt: null, host: { id: 'host', displayName: 'Maya Host', handle: 'maya' },
      takenCount: 4, goingCount: 3, paidCount: 2, pendingCount: 1, refundCount: 3,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/@x\.test|pi_\d|"userId"/);
  });
});

it('GET /admin/meetups has going, paid and refund counts', async () => {
  await seats(EVENTS[0]);
  const res = await get('/meetups');
  expect(res.body.data[0]).toMatchObject({ id: 'm1', status: 'UPCOMING', goingCount: 3, paidCount: 2, pendingCount: 1, refundCount: 3 });
});

describe.each(EVENTS)('POST /admin$path/cancel', (e) => {
  const listed = async () => (await get(`/${e.kind}s`)).body.data.find((x: any) => x.id === e.id);

  it('refunds exactly the people the list counted and writes an audit entry', async () => {
    await seats(e);
    const before = await listed();
    const res = await cancel(e.path);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ cancelled: true, refundCents: 3 * PRICE });
    expect(refunds()).toEqual(['pi_1', 'pi_2', 'pi_3']);
    expect(refunds()).toHaveLength(before.refundCount);
    expect(audits()).toEqual([{ adminId: 'a1', action: e.action, target: e.target, meta: res.body.data }]);
    expect(await listed()).toMatchObject({ status: 'CANCELLED', refundCount: 0, pendingCount: 0 });
  });

  it('cancelling twice does not refund twice', async () => {
    await seats(e);
    await cancel(e.path);
    const again = await cancel(e.path);
    expect(again.status).toBe(200);
    expect(again.body.data.refundCents).toBe(0);
    expect(refunds()).toHaveLength(3);
    expect(h.db.ledgerEntry.rows.filter((l: any) => l.kind === 'REFUND')).toHaveLength(3);
  });

  it('a failed refund is audited, shows as still to do, and a second run finishes only the rest', async () => {
    await seats(e);
    const real = provider.refund;
    provider.refund = async (args: any) => {
      if (args.paymentIntentId === 'pi_2') throw new Error('stripe down');
      return real(args);
    };
    expect((await cancel(e.path)).status).toBe(502);
    expect(audits()).toEqual([{ adminId: 'a1', action: e.action, target: e.target, meta: expect.objectContaining({ failed: true, status: 502 }) }]);
    expect(await listed()).toMatchObject({ status: 'CANCELLED', refundCount: 2, pendingCount: 1 });

    provider.refund = real;
    expect((await cancel(e.path)).body.data.refundCents).toBe(2 * PRICE);
    expect(refunds()).toEqual(['pi_1', 'pi_2', 'pi_3']);
    expect(audits()).toHaveLength(2);
    expect(await listed()).toMatchObject({ refundCount: 0, pendingCount: 0 });
  });

  it('a started event is refused with no refund and no audit entry', async () => {
    await seats(e);
    h.db[e.kind].rows[0].startsAt = inH(-1);
    expect((await cancel(e.path)).status).toBe(400);
    expect(refunds()).toHaveLength(0);
    expect(audits()).toHaveLength(0);
  });
});
