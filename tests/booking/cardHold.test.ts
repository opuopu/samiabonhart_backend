import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { notify } from '../../src/lib/notify';
import * as S from '../../src/modules/Booking/booking.service';
import { creditBalance } from '../../src/modules/Credit/credit.service';
import { bookingBalance } from '../../src/modules/Payment/payment.ledger';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';
import { handleStripeEvent } from '../../src/modules/Payment/payment.service';

let provider: ReturnType<typeof makeProvider>;
const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';
const notified = () => vi.mocked(notify).mock.calls.filter((c) => c[1] === 'booking.requested');
const ledger = (id: string) => h.db.ledgerEntry.rows.filter((e: any) => e.bookingId === id);
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);

const book = (extra: Record<string, unknown> = {}) =>
  S.requestBooking(CLIENT, {
    offerId: 'offer-1',
    startsAt: inHours(72).toISOString(),
    whereKind: 'MY_LOCATION', placeText: 'Cafe Rio',
    placeText: 'Cafe Rio, Main St',
    agree: true,
    ...extra,
  } as any);

let n = 0;
const piEvent = (type: string, piId: string, amountCapturable = 0) =>
  ({ id: `evt_${++n}`, object: 'event', type, data: { object: { id: piId, object: 'payment_intent', amount_capturable: amountCapturable } } }) as any;

const savedEnv = { key: process.env.STRIPE_SECRET_KEY, whsec: process.env.STRIPE_WEBHOOK_SECRET };

beforeEach(async () => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  vi.mocked(notify).mockClear();
  await seed(h.db);
});

afterEach(() => {
  process.env.STRIPE_SECRET_KEY = savedEnv.key;
  process.env.STRIPE_WEBHOOK_SECRET = savedEnv.whsec;
  if (savedEnv.key === undefined) delete process.env.STRIPE_SECRET_KEY;
  if (savedEnv.whsec === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
});

describe('Stripe not configured', () => {
  it('card part > 0: 503, no booking, no credit spent, no ledger', async () => {
    setPaymentProvider(null);
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 1000, reason: 'gift' } });
    await expect(book({ useCredit: true })).rejects.toMatchObject({ statusCode: 503 });
    expect(h.db.booking.rows).toHaveLength(0);
    expect(h.db.ledgerEntry.rows).toHaveLength(0);
    expect(await creditBalance(h.db, CLIENT)).toBe(1000);
  });

  it('fully paid with credit still works and tells the creator at once', async () => {
    setPaymentProvider(null);
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 7000, reason: 'gift' } });
    const r = await book({ useCredit: true });
    expect(r.cardCents).toBe(0);
    expect(r.booking.paymentPending).toBe(false);
    expect(notified()).toHaveLength(1);
  });
});

describe('creator does not see an unconfirmed hold', () => {
  it('hidden and not notified until the webhook confirms the hold', async () => {
    const { booking } = await book();
    expect(booking.paymentPending).toBe(true);
    expect(notified()).toHaveLength(0);
    expect((await S.listBookings(CREATOR, 'creator')).data).toHaveLength(0);
    await expect(S.getBooking(CREATOR, booking.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(S.accept(CREATOR, booking.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(S.decline(CREATOR, booking.id)).rejects.toMatchObject({ statusCode: 404 });
    expect((await S.listBookings(CLIENT, 'client')).data[0].paymentPending).toBe(true);

    expect(await handleStripeEvent(piEvent('payment_intent.amount_capturable_updated', `pi_${booking.id}`, 6000))).toBe(true);
    expect(notified()).toEqual([[CREATOR, 'booking.requested', { bookingId: booking.id, kind: 'SCHEDULED', expiresAt: row(booking.id).expiresAt.toISOString() }, expect.any(Object)]]);
    expect((await S.listBookings(CREATOR, 'creator')).data).toHaveLength(1);
    expect((await S.listBookings(CLIENT, 'client')).data[0].paymentPending).toBe(false);
    await S.accept(CREATOR, booking.id);
    expect(row(booking.id).status).toBe('ACCEPTED');
  });
});

describe('webhook: card hold', () => {
  it('authorise is applied once: one HOLD line, one notification', async () => {
    const { booking } = await book();
    const evt = piEvent('payment_intent.amount_capturable_updated', `pi_${booking.id}`, 6000);
    expect(await handleStripeEvent(evt)).toBe(true);
    expect(await handleStripeEvent(evt)).toBe(false);
    // A second, different event for the same intent changes nothing either.
    expect(await handleStripeEvent(piEvent('payment_intent.amount_capturable_updated', `pi_${booking.id}`, 6000))).toBe(false);
    expect(ledger(booking.id)).toEqual([expect.objectContaining({ kind: 'HOLD', amountCents: 6000, idempotencyKey: `${booking.id}:card_hold` })]);
    expect(notified()).toHaveLength(1);
  });

  it('wrong amount is not treated as a confirmed hold', async () => {
    const { booking } = await book();
    expect(await handleStripeEvent(piEvent('payment_intent.amount_capturable_updated', `pi_${booking.id}`, 100))).toBe(false);
    expect(ledger(booking.id)).toHaveLength(0);
    expect(notified()).toHaveLength(0);
  });

  it('payment_failed leaves the request open so the client can try another card', async () => {
    const { booking } = await book();
    expect(await handleStripeEvent(piEvent('payment_intent.payment_failed', `pi_${booking.id}`))).toBe(false);
    expect(row(booking.id).status).toBe('REQUESTED');
    expect(ledger(booking.id)).toHaveLength(0);
    expect(await S.getPaymentSecret(CLIENT, booking.id)).toMatchObject({ cardCents: 6000 });
  });

  it('canceled cancels once and returns the credit through the ledger', async () => {
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 1000, reason: 'gift' } });
    const { booking } = await book({ useCredit: true });
    expect(await creditBalance(h.db, CLIENT)).toBe(0);
    const evt = piEvent('payment_intent.canceled', `pi_${booking.id}`);
    expect(await handleStripeEvent(evt)).toBe(true);
    expect(await handleStripeEvent(evt)).toBe(false);
    expect(await handleStripeEvent(piEvent('payment_intent.canceled', `pi_${booking.id}`))).toBe(false);
    expect(row(booking.id)).toMatchObject({ status: 'CANCELLED_BY_CLIENT', cancelTier: 'BEFORE_ACCEPT', cancelledBy: null });
    expect(await creditBalance(h.db, CLIENT)).toBe(1000);
    const lines = ledger(booking.id);
    expect(lines.filter((e: any) => e.kind === 'CREDIT_ISSUE')).toEqual([expect.objectContaining({ amountCents: 1000 })]);
    expect(lines.some((e: any) => e.kind === 'CHARGE' || e.kind === 'REFUND')).toBe(false);
    expect(bookingBalance(lines).balanced).toBe(true);
    expect(notified()).toHaveLength(0);
  });

  it('canceled after the booking moved on is ignored', async () => {
    const { booking } = await book();
    await handleStripeEvent(piEvent('payment_intent.amount_capturable_updated', `pi_${booking.id}`, 6000));
    await S.decline(CREATOR, booking.id);
    expect(await handleStripeEvent(piEvent('payment_intent.canceled', `pi_${booking.id}`))).toBe(false);
    expect(row(booking.id).status).toBe('DECLINED');
  });
});

describe('expiry of a request whose hold never got confirmed', () => {
  it('voids the intent, returns credit, runs once', async () => {
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 1000, reason: 'gift' } });
    const { booking } = await book({ useCredit: true });
    const later = inHours(25);
    expect(await S.expireBooking(booking.id, later)).toBe(true);
    expect(await S.expireBooking(booking.id, later)).toBe(false);
    expect(row(booking.id).status).toBe('EXPIRED');
    expect(provider.calls.filter((c) => c.name === 'cancel')).toEqual([{ name: 'cancel', args: { id: `pi_${booking.id}`, key: `${booking.id}:void` } }]);
    expect(await creditBalance(h.db, CLIENT)).toBe(1000);
    const lines = ledger(booking.id);
    expect(lines.filter((e: any) => e.kind === 'CREDIT_ISSUE')).toEqual([expect.objectContaining({ amountCents: 1000 })]);
    expect(bookingBalance(lines).balanced).toBe(true);
    expect(notified()).toHaveLength(0);
  });
});

describe('GET /bookings/:id/payment-secret', () => {
  it('only the client who owns the booking', async () => {
    const { booking } = await book();
    await expect(S.getPaymentSecret(CREATOR, booking.id)).rejects.toMatchObject({ statusCode: 403 });
    await expect(S.getPaymentSecret('someone-else', booking.id)).rejects.toMatchObject({ statusCode: 403 });
    const secret = await S.getPaymentSecret(CLIENT, booking.id);
    expect(secret).toMatchObject({ clientSecret: `secret_pi_${booking.id}`, cardCents: 6000 });
    expect(Object.keys(secret).sort()).toEqual(['cardCents', 'clientSecret', 'customerEphemeralKeySecret', 'customerId']);
  });

  it('only while the hold is pending', async () => {
    const { booking } = await book();
    provider.piStatus = 'requires_capture';
    await expect(S.getPaymentSecret(CLIENT, booking.id)).rejects.toMatchObject({ statusCode: 409 });
    provider.piStatus = 'requires_payment_method';
    await handleStripeEvent(piEvent('payment_intent.amount_capturable_updated', `pi_${booking.id}`, 6000));
    await expect(S.getPaymentSecret(CLIENT, booking.id)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('no card part: nothing to fetch', async () => {
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 7000, reason: 'gift' } });
    const { booking } = await book({ useCredit: true });
    await expect(S.getPaymentSecret(CLIENT, booking.id)).rejects.toMatchObject({ statusCode: 409 });
  });
});
