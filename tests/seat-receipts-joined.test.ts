import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

// Receipts of paid seats and the list of joined meetups: only for the person who has the seat.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/lib/plus', async (real) => ({ ...(await real<object>()), isPlus: vi.fn(async (id: string) => id !== 'ben') }));

import app from '../src/app';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { previewPending } from '../src/modules/Booking/booking.preview';
import { seatRefundInfo } from '../src/modules/SeatPayment/seatRefund';

const inH = (n: number) => new Date(Date.now() + n * 3_600_000);
const get = (path: string, who: string) => request(app).get(`/api/v1${path}`).set('Authorization', `Bearer ${jwt.sign({ id: who }, 'test-secret')}`);
const pay = (id: string, userId: string, kind: string, amountCents: number, idempotencyKey: string, createdAt = inH(-2)) =>
  h.db.ledgerEntry.create({ data: { id, userId, kind, amountCents, currency: 'usd', status: 'DONE', idempotencyKey, scheduledFor: null, createdAt } });

beforeEach(async () => {
  const db: any = makeDb();
  db.meetup = table('meetup', () => ({ cancelledAt: null, approved: true, capacity: 8, priceCents: 1500, placeText: 'Bayfront Park' }));
  db.meetupRsvp = table('meetupRsvp', () => ({ paymentStatus: 'FREE', amountCents: 0, paymentIntentId: null, changedAt: null }));
  db.workshop = table('workshop', () => ({ cancelledAt: null }));
  h.db = db;
  clearBusinessRuleCache();
  await db.user.create({ data: { id: 'host', role: 'CREATOR', idStatus: 'VERIFIED', blueCheck: true, displayName: 'Leo Grant', handle: 'leo' } });
  for (const id of ['ann', 'ben']) await db.user.create({ data: { id, role: 'CLIENT', idStatus: 'VERIFIED', blueCheck: true } });
  await db.meetup.create({ data: { id: 'walk', hostId: 'host', title: 'Old town colour walk', startsAt: inH(72) } });
  await db.workshop.create({ data: { id: 'light', hostId: 'host', title: 'Window light', startsAt: inH(48) } });
});

describe('GET /payments/receipts/seats', () => {
  beforeEach(async () => {
    // Ann paid 15 and got 6 back, which no rule would give: the amounts must come from the rows. Then she paid again.
    await pay('c1', 'ann', 'CHARGE', 1500, 'meetup:walk:pi_1:charge');
    await pay('r1', 'ann', 'REFUND', 600, 'meetup:walk:pi_1:refund_member');
    await pay('c2', 'ann', 'CHARGE', 1500, 'meetup:walk:pi_12:charge');
    await pay('c3', 'ann', 'CHARGE', 4000, 'workshop:light:pi_3:charge');
    await pay('c4', 'ben', 'CHARGE', 1500, 'meetup:walk:pi_4:charge');
    await pay('b1', 'ann', 'CHARGE', 6500, 'booking-1:charge');
    await pay('t1', 'host', 'TRANSFER', 810, 'meetup:walk:pi_1:transfer');
  });

  it('lists the seats this person paid, with what came back', async () => {
    const res = await get('/payments/receipts/seats', 'ann');
    expect(res.status).toBe(200);
    expect(res.body.meta.total).toBe(3);
    const by = Object.fromEntries(res.body.data.map((r: any) => [r.id, r]));
    expect(Object.keys(by).sort()).toEqual(['c1', 'c2', 'c3']);
    expect(by.c1).toMatchObject({ title: 'Old town colour walk', counterpart: 'Leo Grant', seat: { kind: 'meetup', eventId: 'walk', cancelled: false }, totals: { cardCents: 1500, refundedCents: 600, totalCents: 900 } });
    expect(by.c1.lines.map((l: any) => [l.kind, l.amountCents])).toEqual([['CHARGE', 1500], ['REFUND', 600]]);
    expect(by.c2.totals).toMatchObject({ refundedCents: 0, totalCents: 1500 });
    expect(by.c3).toMatchObject({ seat: { kind: 'workshop' }, title: 'Window light', priceCents: 4000 });
    expect(JSON.stringify(res.body)).not.toContain('pi_');
  });

  it('opens for the payer only', async () => {
    expect((await get('/payments/receipts/seats/c1', 'ann')).body.data).toMatchObject({ id: 'c1', totals: { refundedCents: 600 } });
    for (const who of ['ben', 'host']) expect((await get('/payments/receipts/seats/c1', who)).status).toBe(404);
    // Not the payment of a seat.
    for (const id of ['r1', 'b1', 'nothing']) expect((await get(`/payments/receipts/seats/${id}`, 'ann')).status).toBe(404);
    expect((await get('/payments/receipts/seats', 'host')).body.data).toEqual([]);
    expect((await request(app).get('/api/v1/payments/receipts/seats')).status).toBe(401);
  });
});

describe('GET /meetups/joined', () => {
  it('has the seats of this person, without those they gave up', async () => {
    await h.db.meetup.create({ data: { id: 'off', hostId: 'host', title: 'Rooftop', startsAt: inH(30), cancelledAt: new Date() } });
    await h.db.meetup.create({ data: { id: 'left', hostId: 'host', title: 'Harbour', startsAt: inH(30) } });
    const seat = (meetupId: string, userId: string, paymentStatus: string) => h.db.meetupRsvp.create({ data: { meetupId, userId, paymentStatus, amountCents: 1500 } });
    await seat('walk', 'ben', 'PAID');
    await seat('off', 'ben', 'REFUNDED');
    await seat('left', 'ben', 'REFUNDED');
    await seat('walk', 'ann', 'PENDING');
    // Ben has no Plus (any more) and still finds them.
    const ben = (await get('/meetups/joined', 'ben')).body.data;
    expect(ben.map((m: any) => [m.id, m.cancelled, m.paymentStatus, m.going])).toEqual([['walk', false, 'PAID', 1], ['off', true, 'REFUNDED', 0]]);
    expect((await get('/meetups/joined', 'ann')).body.data.map((m: any) => m.id)).toEqual(['walk']);
    expect((await get('/meetups/joined', 'host')).body.data).toEqual([]);
  });
});

describe('what a seat gives back', () => {
  const now = new Date('2027-01-05T10:00:00Z');
  const startsAt = new Date('2027-01-10T10:00:00Z');
  const seat = { amountCents: 1500, startsAt, cancelled: false };
  it('follows the same rules as leaving', async () => {
    expect(await seatRefundInfo(seat, now)).toEqual({ amountCents: 1500, nowCents: 1500, lateCents: 0, fullUntil: new Date('2027-01-09T10:00:00Z') });
    expect(await seatRefundInfo(seat, new Date('2027-01-10T01:00:00Z'))).toMatchObject({ nowCents: 0 });
    expect(await seatRefundInfo({ ...seat, fullRefund: true }, new Date('2027-01-10T01:00:00Z'))).toMatchObject({ nowCents: 1500, fullUntil: startsAt });
    await h.db.businessRule.create({ data: { key: 'SEAT_LATE_REFUND_RATE', value: 0.5 } });
    clearBusinessRuleCache();
    expect(await seatRefundInfo(seat, new Date('2027-01-10T01:00:00Z'))).toMatchObject({ nowCents: 750, lateCents: 750 });
  });
  it('is nothing for a free, cancelled or started one', async () => {
    expect(await seatRefundInfo({ ...seat, amountCents: 0 }, now)).toBeNull();
    expect(await seatRefundInfo({ ...seat, cancelled: true }, now)).toBeNull();
    expect(await seatRefundInfo(seat, startsAt)).toBeNull();
  });
});

it('a photo preview is pending until it is made or given up', () => {
  const photo = { fileUrl: 'https://cdn.test/a.jpg', previewUrl: null, previewAttempts: 0 };
  expect(previewPending(photo)).toBe(true);
  expect(previewPending({ ...photo, previewUrl: 'https://cdn.test/p.jpg' })).toBe(false);
  expect(previewPending({ ...photo, previewUrl: photo.fileUrl })).toBe(true);
  expect(previewPending({ ...photo, previewAttempts: 8 })).toBe(false);
  expect(previewPending({ ...photo, fileUrl: 'https://cdn.test/a.mp4' })).toBe(false);
});
