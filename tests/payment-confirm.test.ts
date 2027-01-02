import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed, table } from './booking/fakes';

// Payments without a webhook: the app asks, or the minute job finds them. Stripe is always the source.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, notify: vi.fn() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: h.notify }));

import app from '../src/app';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { confirmMissedPayments } from '../src/modules/Payment/payment.confirm';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';
import { handleStripeEvent } from '../src/modules/Payment/payment.service';

const CLIENT = 'client-1';
const OFFER = '7f1f8f4e-0f43-4a53-9a5e-0d2d6f3d9b31';
const DONE = '7f1f8f4e-0f43-4a53-9a5e-0d2d6f3d9b32';
const PRICE = 6000;
const LATER = () => inHours(0.1);

let provider: ReturnType<typeof makeProvider>;
const post = (id: string, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set('Authorization', `Bearer ${jwt.sign({ id }, 'test-secret')}`).send(body);
const calls = (name: string) => provider.calls.filter((c) => c.name === name);
const lines = (kind: string) => h.db.ledgerEntry.rows.filter((e: any) => e.kind === kind);
let evt = 0;
const event = (type: string, object: object) => handleStripeEvent({ id: `evt_c${++evt}`, type, data: { object } } as any);

beforeEach(async () => {
  h.notify.mockReset().mockResolvedValue(null);
  h.db = makeDb();
  for (const t of ['subscription', 'violation', 'block', 'idempotencyKey']) h.db[t] = table(t);
  h.db.$queryRaw = async () => []; // the row lock of a tip
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  await seed(h.db);
  Object.assign(h.db.user.rows.find((u: any) => u.id === CLIENT), { role: 'CLIENT' });
  await h.db.user.create({ data: { id: 'stranger', role: 'CLIENT' } });
  Object.assign(h.db.offer.rows[0], { id: OFFER, kind: 'STANDARD', format: 'IN_PERSON', title: 'Photos', durationMin: 60 });
});

describe('bookings', () => {
  const book = async () => {
    const r = await post(CLIENT, '/bookings', { offerId: OFFER, startsAt: inHours(72).toISOString(), whereKind: 'CREATOR_SPOT', agree: true });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.booking.id as string;
  };
  const confirm = (id: string, who = CLIENT) => post(who, `/bookings/${id}/confirm-payment`, { status: 'succeeded' });
  const webhook = (id: string) => event('payment_intent.amount_capturable_updated', { id: `pi_${id}`, amount_capturable: PRICE });
  const requested = () => h.notify.mock.calls.filter((c) => c[0] === 'creator-user-1');

  it('confirms once, before, after and together with the webhook', async () => {
    const id = await book();
    provider.piStatus = 'requires_capture';
    expect(requested()).toHaveLength(0);
    const r = await confirm(id);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ id, status: 'REQUESTED', paymentPending: false, cardCents: PRICE });
    expect(await webhook(id)).toBe(false);
    await Promise.all([confirm(id), webhook(id), confirm(id)]);
    expect(lines('HOLD')).toHaveLength(1);
    expect(requested()).toHaveLength(1);
    expect(calls('capture')).toHaveLength(0);

    h.db.booking.rows.splice(0);
    h.db.ledgerEntry.rows.splice(0);
    h.notify.mockClear();
    const next = await book();
    await Promise.all([webhook(next), confirm(next)]);
    expect(lines('HOLD')).toHaveLength(1);
    expect(requested()).toHaveLength(1);
  });

  it('404 for anyone else, also the creator', async () => {
    const id = await book();
    provider.piStatus = 'requires_capture';
    Object.assign(h.db.user.rows.find((u: any) => u.id === 'creator-user-1'), { role: 'BOTH' });
    for (const who of ['stranger', 'creator-user-1']) expect((await confirm(id, who)).status).toBe(404);
    expect(calls('getPaymentIntent')).toHaveLength(0);
    expect(lines('HOLD')).toHaveLength(0);
  });

  it.each([
    ['amount', { amountCents: 100, capturableCents: 100 }], ['held amount', { capturableCents: 100 }], ['id', { id: 'pi_other' }],
    ['currency', { currency: 'eur' }], ['booking', { metadata: { bookingId: 'other' } }],
  ])('refuses a payment with another %s', async (what, over) => {
    const id = await book();
    Object.assign(provider, { piStatus: 'requires_capture', piOver: over });
    const r = await confirm(id);
    if (what === 'held amount') expect(r.body.data.paymentPending).toBe(true);
    else expect(r.status).toBe(409);
    expect(await confirmMissedPayments(LATER())).toBe(0);
    expect(lines('HOLD')).toHaveLength(0);
    expect(requested()).toHaveLength(0);
  });

  it('a card not paid yet changes nothing, whatever the app says; Stripe away is 503', async () => {
    const id = await book();
    const before = JSON.stringify(h.db.booking.rows);
    expect((await confirm(id)).body.data.paymentPending).toBe(true);
    provider.failStatus = true;
    expect((await confirm(id)).status).toBe(503);
    expect(JSON.stringify(h.db.booking.rows)).toBe(before);
    expect(lines('HOLD')).toHaveLength(0);
  });

  it('the job confirms a missed event once, and only between 1 minute and 24 hours', async () => {
    const id = await book();
    provider.piStatus = 'requires_capture';
    expect(await confirmMissedPayments(new Date())).toBe(0);
    expect(await confirmMissedPayments(inHours(25))).toBe(0);
    expect(await confirmMissedPayments(LATER())).toBe(1);
    expect(await confirmMissedPayments(LATER())).toBe(0);
    expect(await webhook(id)).toBe(false);
    expect(lines('HOLD')).toHaveLength(1);
    expect(requested()).toHaveLength(1);
  });
});

describe('meetup and workshop seats', () => {
  const EVENT = 'event-1';
  const seat = async (kind: 'meetup' | 'workshop') => {
    const [events, seats, key] = kind === 'meetup' ? ['meetup', 'meetupRsvp', 'meetupId'] : ['workshop', 'workshopEnrolment', 'workshopId'];
    await h.db[events].create({ data: { id: EVENT, hostId: 'creator-user-1', title: 'Reel jam', startsAt: inHours(72) } });
    await h.db[seats].create({ data: { [key]: EVENT, userId: CLIENT, amountCents: 2000, paymentIntentId: `pi_${kind}:${EVENT}`, paymentStatus: 'PENDING' } });
    await provider.createPaymentIntent({ bookingId: `${kind}:${EVENT}`, amountCents: 2000, currency: 'usd', idempotencyKey: 'k', metadata: { kind, eventId: EVENT, userId: CLIENT } });
  };

  it.each(['meetup', 'workshop'] as const)('%s: pays the seat once, by the app or by the job', async (kind) => {
    await seat(kind);
    const path = `/${kind}s/${EVENT}/confirm-payment`;
    expect((await post('stranger', path)).status).toBe(404);
    expect((await post(CLIENT, path)).body.data).toEqual({ paymentStatus: 'PENDING', paymentPending: true, amountCents: 2000 });
    expect(calls('capture')).toHaveLength(0);
    provider.piStatus = 'requires_capture';
    if (kind === 'workshop') expect(await confirmMissedPayments(LATER())).toBe(1);
    expect((await post(CLIENT, path)).body.data).toEqual({ paymentStatus: 'PAID', paymentPending: false, amountCents: 2000 });
    await event('payment_intent.amount_capturable_updated', { id: `pi_${kind}:${EVENT}`, amount_capturable: 2000 });
    expect(await confirmMissedPayments(LATER())).toBe(0);
    expect(lines('CHARGE').map((e: any) => e.amountCents)).toEqual([2000]);
    expect(calls('capture')).toHaveLength(1);
  });

  it('a seat captured at Stripe but not saved is saved', async () => {
    await seat('meetup');
    provider.piStatus = 'succeeded';
    expect((await post(CLIENT, `/meetups/${EVENT}/confirm-payment`)).body.data.paymentStatus).toBe('PAID');
    expect(lines('CHARGE')).toHaveLength(1);
  });

  it('refuses a payment made for someone else', async () => {
    await seat('meetup');
    Object.assign(provider, { piStatus: 'requires_capture', piOver: { metadata: { bookingId: `meetup:${EVENT}`, userId: 'stranger' } } });
    expect((await post(CLIENT, `/meetups/${EVENT}/confirm-payment`)).status).toBe(409);
    expect(calls('capture')).toHaveLength(0);
  });
});

describe('tips', () => {
  beforeEach(async () => {
    await h.db.booking.create({ data: { id: DONE, clientId: CLIENT, creatorId: 'creator-1', status: 'RELEASED', currency: 'usd', priceCents: PRICE } });
    await h.db.review.create({ data: { bookingId: DONE, authorId: CLIENT, tipCents: 500 } });
    h.db.review.findUnique = async ({ where }: any) => h.db.review.findFirst({ where: where.bookingId_authorId });
    const r = await post(CLIENT, '/payments/tips', { bookingId: DONE });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
  const confirm = (who = CLIENT) => post(who, '/payments/tips/confirm', { bookingId: DONE });
  const webhook = () => event('payment_intent.succeeded', { id: `pi_${DONE}`, amount: 500, amount_received: 500, currency: 'usd', metadata: { kind: 'tip', bookingId: DONE } });

  it('records the tip once, before and after the webhook', async () => {
    expect((await confirm('stranger')).status).toBe(404);
    expect((await confirm()).body.data).toEqual({ paid: false, amountCents: 500, currency: 'usd' });
    provider.piStatus = 'succeeded';
    expect((await confirm()).body.data.paid).toBe(true);
    expect(await webhook()).toBe(false);
    expect((await confirm()).body.data.paid).toBe(true);
    expect(lines('TIP')).toHaveLength(1);
    expect(lines('TRANSFER')).toHaveLength(1);
  });

  it('the job records a missed tip once; another amount is refused', async () => {
    Object.assign(provider, { piStatus: 'succeeded', piOver: { amountCents: 50 } });
    expect((await confirm()).status).toBe(409);
    expect(await confirmMissedPayments(LATER())).toBe(0);
    provider.piOver = {};
    expect(await confirmMissedPayments(LATER())).toBe(1);
    expect(await confirmMissedPayments(LATER())).toBe(0);
    expect(lines('TIP')).toHaveLength(1);
  });
});
