import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed } from './booking/fakes';

// T-060 saved cards: one Stripe customer per client, sent with every client secret.

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { logger } from '../src/lib/logger';
import * as S from '../src/modules/Booking/booking.service';
import { creditBalance } from '../src/modules/Credit/credit.service';
import { deleteStripeCustomer, listSavedCards, removeSavedCard } from '../src/modules/Payment/payment.customer';
import { setPaymentProvider, StripeProvider } from '../src/modules/Payment/payment.provider';
import { openSeatPayment, resumeSeatPayment } from '../src/modules/SeatPayment/seatPayment.service';

const CLIENT = 'client-1';
const CUS = `cus_${CLIENT}`;
let provider: ReturnType<typeof makeProvider>;
const calls = (name: string) => provider.calls.filter((c) => c.name === name);
const user = () => h.db.user.rows.find((u: any) => u.id === CLIENT);

const book = (extra: Record<string, unknown> = {}) =>
  S.requestBooking(CLIENT, {
    offerId: 'offer-1',
    startsAt: inHours(72).toISOString(),
    whereKind: 'MY_LOCATION', placeText: 'Cafe Rio',
    placeText: 'Cafe Rio, Main St',
    agree: true,
    ...extra,
  } as any);

const savedEnv = { key: process.env.STRIPE_SECRET_KEY, whsec: process.env.STRIPE_WEBHOOK_SECRET };
const noStripe = () => {
  setPaymentProvider(null);
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
};

beforeEach(async () => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  await seed(h.db);
});

afterEach(() => {
  setPaymentProvider(null);
  for (const [k, v] of [['STRIPE_SECRET_KEY', savedEnv.key], ['STRIPE_WEBHOOK_SECRET', savedEnv.whsec]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('customer', () => {
  it('is created once, stored, and reused for the next payment', async () => {
    await book();
    await openSeatPayment('meetup', 'm1', CLIENT, 1500, async () => undefined);
    expect(calls('createPaymentIntent').map((c) => c.args.customerId)).toEqual([CUS, CUS]);
    expect(calls('createCustomer')).toEqual([{ name: 'createCustomer', args: { userId: CLIENT } }]);
    expect(user().stripeCustomerId).toBe(CUS);
  });

  it('a customer stored by a parallel request wins', async () => {
    provider.createCustomer = async () => {
      user().stripeCustomerId = 'cus_first';
      return { id: 'cus_second' };
    };
    await book();
    expect(calls('createPaymentIntent')[0].args.customerId).toBe('cus_first');
    expect(user().stripeCustomerId).toBe('cus_first');
  });
});

describe('client card intents carry the customer', () => {
  it('booking hold: customer on the intent, sheet fields in the response, amount and capture unchanged', async () => {
    const r = await book();
    const args = calls('createPaymentIntent')[0].args;
    expect(args).toMatchObject({ customerId: CUS, amountCents: 6000, currency: 'usd' });
    expect(args.captureMethod).toBeUndefined();
    expect(r).toMatchObject({ clientSecret: 'secret', customerId: CUS, customerEphemeralKeySecret: `ek_${CUS}`, cardCents: 6000 });
  });

  it('booking paid fully with credit: no customer, null sheet fields', async () => {
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 7000, reason: 'gift' } });
    const r = await book({ useCredit: true });
    expect(r).toMatchObject({ clientSecret: null, customerId: null, customerEphemeralKeySecret: null });
    expect(calls('createCustomer')).toHaveLength(0);
  });

  it('seat payment: customer on the intent and in the response', async () => {
    const r = await openSeatPayment('meetup', 'm1', CLIENT, 1500, async () => undefined);
    expect(calls('createPaymentIntent')[0].args).toMatchObject({ customerId: CUS, amountCents: 1500, currency: 'usd' });
    expect(r).toEqual({ clientSecret: 'secret', customerId: CUS, customerEphemeralKeySecret: `ek_${CUS}`, amountCents: 1500 });
  });

  it('reopened sheet gets a key only when the intent has this user\'s customer', async () => {
    const { booking } = await book();
    provider.piCustomer = CUS;
    expect(await S.getPaymentSecret(CLIENT, booking.id)).toMatchObject({ customerId: CUS, customerEphemeralKeySecret: `ek_${CUS}` });
    provider.piCustomer = null;
    expect(await S.getPaymentSecret(CLIENT, booking.id)).toMatchObject({ customerId: null, customerEphemeralKeySecret: null });
    provider.piCustomer = 'cus_someone_else';
    expect(await resumeSeatPayment('pi_x', CLIENT)).toMatchObject({ clientSecret: 'secret_pi_x', customerId: null, customerEphemeralKeySecret: null });
  });

  it('StripeProvider sends customer, never setup_future_usage, and keeps capture_method', async () => {
    const p = new StripeProvider('sk_test_dummy', 'whsec', undefined, 'x://r', 'x://f');
    const create = vi.fn(async (_params: any) => ({ id: 'pi_1', client_secret: 's' }));
    (p as any).stripe = { paymentIntents: { create } };
    await p.createPaymentIntent({ bookingId: 'b1', customerId: 'cus_1', amountCents: 500, currency: 'usd', idempotencyKey: 'k' });
    await p.createPaymentIntent({ bookingId: 'b2', amountCents: 700, currency: 'usd', idempotencyKey: 'k2', captureMethod: 'automatic' });
    expect(create.mock.calls[0][0]).toMatchObject({ customer: 'cus_1', amount: 500, capture_method: 'manual' });
    expect(create.mock.calls[0][0]).not.toHaveProperty('setup_future_usage');
    expect(create.mock.calls[1][0]).not.toHaveProperty('customer');
    expect(create.mock.calls[1][0]).toMatchObject({ amount: 700, capture_method: 'automatic' });
  });
});

describe('saved cards list and delete', () => {
  it('list returns only id, brand, last4 and expiry', async () => {
    user().stripeCustomerId = CUS;
    provider.cards[CUS] = [{ id: 'pm_1', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030, fingerprint: 'secretish' }];
    expect(await listSavedCards(CLIENT)).toEqual([{ id: 'pm_1', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030 }]);

    const p = new StripeProvider('sk_test_dummy', 'whsec', undefined, 'x://r', 'x://f');
    const full = { id: 'pm_2', customer: CUS, billing_details: { name: 'A', email: 'a@x.io' }, card: { brand: 'mastercard', last4: '4444', exp_month: 1, exp_year: 2031, fingerprint: 'fp', country: 'US' } };
    (p as any).stripe = { customers: { listPaymentMethods: vi.fn(async () => ({ data: [full] })) } };
    expect(await p.listCards(CUS)).toEqual([{ id: 'pm_2', brand: 'mastercard', last4: '4444', expMonth: 1, expYear: 2031 }]);
  });

  it('no customer yet: empty list', async () => {
    expect(await listSavedCards(CLIENT)).toEqual([]);
    expect(calls('listCards')).toHaveLength(0);
  });

  it('deleting another customer\'s card is 404 and nothing is detached', async () => {
    user().stripeCustomerId = CUS;
    provider.cards[CUS] = [{ id: 'pm_mine', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030 }];
    provider.cards.cus_other = [{ id: 'pm_theirs', brand: 'visa', last4: '1111', expMonth: 1, expYear: 2030 }];
    await expect(removeSavedCard(CLIENT, 'pm_theirs')).rejects.toMatchObject({ statusCode: 404 });
    expect(provider.cards.cus_other).toHaveLength(1);
    await expect(removeSavedCard(CLIENT, '../../v1/customers')).rejects.toMatchObject({ statusCode: 404 });
    expect(await removeSavedCard(CLIENT, 'pm_mine')).toEqual({ removed: true });
    expect(provider.cards[CUS]).toHaveLength(0);
  });

  it('a user with no customer gets 404 and Stripe is not called', async () => {
    await expect(removeSavedCard(CLIENT, 'pm_any')).rejects.toMatchObject({ statusCode: 404 });
    expect(calls('detachCard')).toHaveLength(0);
  });

  it('StripeProvider.detachCard checks the owner before detaching', async () => {
    const p = new StripeProvider('sk_test_dummy', 'whsec', undefined, 'x://r', 'x://f');
    const detach = vi.fn(async () => ({}));
    const retrieve = vi.fn(async (id: string) => {
      if (id === 'pm_gone') throw Object.assign(new Error('missing'), { code: 'resource_missing' });
      return { id, customer: id === 'pm_mine' ? CUS : 'cus_other' };
    });
    (p as any).stripe = { paymentMethods: { retrieve, detach } };
    expect(await p.detachCard(CUS, 'pm_theirs')).toBe(false);
    expect(await p.detachCard(CUS, 'pm_gone')).toBe(false);
    expect(detach).not.toHaveBeenCalled();
    expect(await p.detachCard(CUS, 'pm_mine')).toBe(true);
    expect(detach).toHaveBeenCalledTimes(1);
  });
});

describe('Stripe not configured', () => {
  it('booking: same 503 as before, no customer, no booking, credit untouched', async () => {
    noStripe();
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 1000, reason: 'gift' } });
    await expect(book({ useCredit: true })).rejects.toMatchObject({ statusCode: 503 });
    expect(h.db.booking.rows).toHaveLength(0);
    expect(await creditBalance(h.db, CLIENT)).toBe(1000);
    expect(user().stripeCustomerId ?? null).toBeNull();
  });

  it('seat payment: 503', async () => {
    noStripe();
    await expect(openSeatPayment('meetup', 'm1', CLIENT, 1500, async () => undefined)).rejects.toMatchObject({ statusCode: 503 });
  });

  it('cards: list with a stored customer and delete are 503', async () => {
    noStripe();
    user().stripeCustomerId = CUS;
    await expect(listSavedCards(CLIENT)).rejects.toMatchObject({ statusCode: 503 });
    await expect(removeSavedCard(CLIENT, 'pm_1')).rejects.toMatchObject({ statusCode: 503 });
  });
});

describe('account delete', () => {
  it('deletes the Stripe customer; a failure is logged, not thrown', async () => {
    await deleteStripeCustomer(CLIENT, CUS);
    expect(calls('deleteCustomer')).toEqual([{ name: 'deleteCustomer', args: { customerId: CUS } }]);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as any);
    provider.deleteCustomer = async () => {
      throw new Error('stripe down');
    };
    await expect(deleteStripeCustomer(CLIENT, CUS)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    await deleteStripeCustomer(CLIENT, null);
    warn.mockRestore();
  });
});
