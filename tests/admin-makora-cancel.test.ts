import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, makeProvider, table } from './booking/fakes';

// Makora cancels a meetup or workshop, or takes back the approval of a meetup: refunds once, and who is told what.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, notify: vi.fn() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: h.notify }));

import app from '../src/app';
import { cancelMeetup } from '../src/modules/Meetup/meetup.service';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';

const inH = (hrs: number) => new Date(Date.now() + hrs * 3_600_000);
const PRICE = 1500;
const send = (method: 'post' | 'patch' | 'get', path: string, body?: object) => {
  const r = request(app)[method](`/api/v1/admin${path}`).set('Authorization', jwt.sign({ id: 'admin', mfa: 1000 }, 'test-secret'));
  return body ? r.send(body) : r;
};
const withdraw = (body: object = {}) => send('patch', '/meetups/m1/approval', { approved: false, ...body });

let provider: ReturnType<typeof makeProvider>;
const refunds = () => provider.calls.filter((c) => c.name === 'refund').map((c) => `${c.args.paymentIntentId}:${c.args.amountCents}`).sort();
const bodies = (userId: string) => h.notify.mock.calls.filter((c) => c[0] === userId).map((c) => c[3].body);
const meetup = () => h.db.meetup.rows[0];
const actions = () => h.db.auditLog.rows.map((a: any) => a.action);

const KINDS = [
  { kind: 'meetup', seats: 'meetupRsvp', fk: 'meetupId', id: 'm1' },
  { kind: 'workshop', seats: 'workshopEnrolment', fk: 'workshopId', id: 'w1' },
] as const;
type TKind = (typeof KINDS)[number];
async function seat(k: TKind, userId: string, paymentStatus: string, pi: string | null = null) {
  await h.db[k.seats].create({ data: { [k.fk]: k.id, userId, paymentStatus, paymentIntentId: pi, amountCents: pi ? PRICE : 0 } });
  if (pi && paymentStatus !== 'PENDING') await h.db.ledgerEntry.create({ data: { kind: 'CHARGE', amountCents: PRICE, idempotencyKey: `${k.kind}:${k.id}:${pi}:charge` } });
}

beforeEach(async () => {
  const db: any = makeDb();
  db.adminUser = table('adminUser');
  db.meetup = table('meetup', () => ({ cancelledAt: null }), { rsvps: (m) => db.meetupRsvp.rows.filter((r: any) => r.meetupId === m.id) });
  h.db = db;
  h.notify.mockReset().mockResolvedValue(null);
  await db.user.create({ data: { id: 'admin', email: 'admin@x.test', role: 'ADMIN' } });
  await db.adminUser.create({ data: { id: 'a1', email: 'admin@x.test', role: 'ADMIN', totpEnabledAt: new Date(1000) } });
  await db.meetup.create({ data: { id: 'm1', hostId: 'host', title: 'Reel jam', approved: true, startsAt: inH(72), capacity: 9, priceCents: PRICE } });
  await db.workshop.create({ data: { id: 'w1', hostId: 'host', title: 'Edit basics', startsAt: inH(72), priceCents: PRICE } });
  provider = makeProvider();
  setPaymentProvider(provider);
});

describe.each(KINDS)('Makora cancels a $kind', (k) => {
  const cancel = (body?: object) => send('post', `/${k.kind}s/${k.id}/cancel`, body);

  it('refunds in full and tells attendees and host that Makora did it, with the reason', async () => {
    await seat(k, 'paid', 'PAID', 'pi_1');
    await seat(k, 'free', 'FREE');
    const res = await cancel({ reason: ' The venue is closed. ' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ cancelled: true, refundCents: PRICE, people: 2 });
    expect(refunds()).toEqual(['pi_1:1500']);
    expect(bodies('paid')).toEqual(['Makora cancelled it. Reason: The venue is closed. Your money is on its way back to your card.']);
    expect(bodies('free')).toEqual(['Makora cancelled it. Reason: The venue is closed.']);
    expect(bodies('host')).toEqual(['Makora cancelled it. Reason: The venue is closed. Everyone who paid gets their money back.']);
    expect(h.db.auditLog.rows[0].meta).toMatchObject({ reason: 'The venue is closed.', refundCents: PRICE });
  });

  it('works without a body, and a second or simultaneous press refunds and tells nobody again', async () => {
    await seat(k, 'paid', 'PAID', 'pi_1');
    await seat(k, 'free', 'FREE');
    await Promise.all([cancel(), cancel()]);
    await cancel();
    expect(h.db.ledgerEntry.rows.filter((l: any) => l.kind === 'REFUND')).toHaveLength(1);
    expect(new Set(provider.calls.filter((c) => c.name === 'refund').map((c) => c.args.idempotencyKey)).size).toBe(1);
    expect(bodies('paid')).toEqual(['Makora cancelled it. Your money is on its way back to your card.']);
    expect(bodies('free')).toEqual(['Makora cancelled it.']);
    expect(bodies('host')).toHaveLength(1);
  });

  it('a reason over 500 characters is refused before anything happens', async () => {
    await seat(k, 'paid', 'PAID', 'pi_1');
    expect((await cancel({ reason: 'x'.repeat(501) })).status).toBe(400);
    expect(refunds()).toEqual([]);
  });
});

it('a host who finishes refunds of a cancel by Makora does not get the blame', async () => {
  await seat(KINDS[0], 'paid', 'PAID', 'pi_1');
  const real = provider.refund;
  provider.refund = async () => { throw new Error('stripe down'); };
  expect((await send('post', '/meetups/m1/cancel', { reason: 'Unsafe place' })).status).toBe(502);
  provider.refund = real;
  await cancelMeetup('host', 'm1');
  expect(bodies('paid')).toEqual(['Makora cancelled it. Reason: Unsafe place. Your money is on its way back to your card.']);
});

it('a cancel by the host still says so, and the host is not told', async () => {
  await seat(KINDS[0], 'paid', 'PAID', 'pi_1');
  await cancelMeetup('host', 'm1');
  expect(bodies('paid')).toEqual(['The host cancelled it. Your money is on its way back to your card.']);
  expect(bodies('host')).toEqual([]);
});

describe('taking back the approval', () => {
  it('with a paid seat it is a cancel by Makora with a full refund, once', async () => {
    await seat(KINDS[0], 'paid', 'PAID', 'pi_1');
    const res = await withdraw({ reason: 'Not a real place' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: 'm1', approved: true, cancelledAt: expect.any(String), cancelled: true, refundCents: PRICE, people: 1 });
    expect((await withdraw()).body.data).toMatchObject({ cancelled: true, refundCents: 0, people: 0 });
    expect(refunds()).toEqual(['pi_1:1500']);
    expect(bodies('paid')).toEqual(['Makora cancelled it. Reason: Not a real place. Your money is on its way back to your card.']);
    expect(bodies('host')).toHaveLength(1);
    expect(actions()).toEqual(['MEETUP_CANCEL', 'MEETUP_CANCEL']);
  });

  it.each([['FREE', null], ['PENDING', 'pi_2']] as const)('a %s seat counts as booked', async (status, pi) => {
    await seat(KINDS[0], 'u1', status, pi);
    expect((await withdraw()).body.data.cancelled).toBe(true);
    expect(meetup().cancelledAt).not.toBeNull();
    expect(refunds()).toEqual([]);
  });

  it('a late canceller whose money was kept gets it back', async () => {
    await seat(KINDS[0], 'left', 'REFUNDED', 'pi_3');
    expect((await withdraw()).body.data).toMatchObject({ cancelled: true, refundCents: PRICE });
  });

  it('without seats it waits again, the host is told once, and two presses write one audit row', async () => {
    const both = await Promise.all([withdraw({ reason: 'Add the address' }), withdraw({ reason: 'Add the address' })]);
    for (const r of both) expect(r.body.data).toMatchObject({ approved: false, cancelledAt: null, cancelled: false, refundCents: 0 });
    expect((await withdraw()).status).toBe(200);
    expect(meetup()).toMatchObject({ approved: false, cancelledAt: null });
    expect(bodies('host')).toEqual(['Makora took back the approval of Reel jam. Reason: Add the address. Nobody can join until it is approved again.']);
    expect(actions()).toEqual(['MEETUP_REJECT']);
  });

  it('a meetup that started is refused and nothing moves', async () => {
    await seat(KINDS[0], 'paid', 'PAID', 'pi_1');
    meetup().startsAt = inH(-1);
    expect((await withdraw()).status).toBe(400);
    expect(refunds()).toEqual([]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('approving works as before, but not for a cancelled meetup', async () => {
    meetup().approved = false;
    expect((await send('patch', '/meetups/m1/approval', { approved: true })).body.data).toMatchObject({ approved: true, cancelled: false });
    meetup().cancelledAt = new Date();
    expect((await send('patch', '/meetups/m1/approval', { approved: true })).status).toBe(409);
  });
});

it('approved=false lists only meetups that still wait, also in the total', async () => {
  await h.db.meetup.create({ data: { id: 'm2', hostId: 'host', title: 'Walk', approved: false, startsAt: inH(5) } });
  await h.db.meetup.create({ data: { id: 'm3', hostId: 'host', title: 'Called off', approved: false, startsAt: inH(6), cancelledAt: new Date() } });
  const waiting = await send('get', '/meetups?approved=false');
  expect(waiting.body.data.map((m: any) => m.id)).toEqual(['m2']);
  expect(waiting.body.meta.total).toBe(1);
  expect((await send('get', '/meetups')).body.meta.total).toBe(3);
});
