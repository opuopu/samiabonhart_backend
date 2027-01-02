import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ledger: [] as any[] }));
const db = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  user: { findUnique: vi.fn(), updateMany: vi.fn() },
  booking: { findUnique: vi.fn(), count: vi.fn() },
  block: { findFirst: vi.fn().mockResolvedValue(null) },
  review: { findUnique: vi.fn(), update: vi.fn() },
  creatorProfile: { findUnique: vi.fn() },
  ledgerEntry: { findFirst: vi.fn(), createMany: vi.fn() },
  businessRule: { findMany: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { bookingBalance } from '../src/modules/Payment/payment.ledger';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';
import { recordTipPaid, splitTip, startTipPayment } from '../src/modules/Payment/payment.tips';
import { startTipSchema } from '../src/modules/Payment/payment.validation';
import { createReviewSchema } from '../src/modules/Review/review.validation';

// A small Stripe: intents with a status, and the same answer for the same key.
const stripe = { intents: new Map<string, { status: string; amount: number }>(), keys: new Map<string, string>() };
const createPaymentIntent = vi.fn(async (i: any) => {
  const id = stripe.keys.get(i.idempotencyKey) ?? `pi_${stripe.intents.size + 1}`;
  if (!stripe.intents.has(id)) stripe.intents.set(id, { status: 'requires_payment_method', amount: i.amountCents });
  stripe.keys.set(i.idempotencyKey, id);
  return { id, clientSecret: `secret_${id}` };
});
const cancel = vi.fn(async (id: string, _key: string) => {
  const pi = stripe.intents.get(id)!;
  if (pi.status !== 'requires_payment_method') throw new Error(`cannot cancel in ${pi.status}`);
  pi.status = 'canceled';
});
/** Payments that can still be paid, or are. */
const live = () => [...stripe.intents.values()].filter((x) => x.status !== 'canceled');
const BOOKING = { id: 'b1', clientId: 'client', creatorId: 'c1', status: 'RELEASED', currency: 'usd' };

beforeEach(() => {
  vi.clearAllMocks();
  h.ledger = [];
  stripe.intents.clear();
  stripe.keys.clear();
  clearBusinessRuleCache();
  setPaymentProvider({
    createPaymentIntent,
    cancel,
    getClientSecret: async (id: string) => ({ clientSecret: `secret_${id}`, status: stripe.intents.get(id)!.status }),
    getPaymentIntent: async (id: string) => {
      const pi = stripe.intents.get(id)!;
      return { id, status: pi.status, amountCents: pi.amount, capturableCents: 0, receivedCents: pi.amount, currency: 'usd', metadata: { kind: 'tip', bookingId: 'b1' } };
    },
    createCustomer: async () => ({ id: 'cus_client' }),
    createEphemeralKey: async (c: string) => ({ secret: `ek_${c}` }),
  } as any);
  db.user.findUnique.mockResolvedValue({ stripeCustomerId: 'cus_client', deletedAt: null });
  db.booking.findUnique.mockResolvedValue(BOOKING);
  db.review.findUnique.mockResolvedValue({ tipCents: 1000 });
  db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1', userId: 'creator' });
  db.ledgerEntry.findFirst.mockResolvedValue(null);
  db.businessRule.findMany.mockResolvedValue([]);
  db.$transaction.mockImplementation(async (cb: any) => cb(db));
  // createMany with skipDuplicates on idempotencyKey, like Postgres.
  db.ledgerEntry.createMany.mockImplementation(async ({ data }: any) => {
    const fresh = data.filter((d: any) => !h.ledger.some((x) => x.idempotencyKey === d.idempotencyKey));
    h.ledger.push(...fresh);
    return { count: fresh.length };
  });
});

describe('tips (PAY-07)', () => {
  it('split is integer cents; default fee 0 means 100% to creator', () => {
    expect(splitTip(1000, 0)).toEqual({ feeCents: 0, creatorCents: 1000 });
    expect(splitTip(999, 0.1)).toEqual({ feeCents: 99, creatorCents: 900 });
    expect(() => splitTip(10.5, 0)).toThrow();
  });

  it('review validation: tip is 0 or at least 50 cents', () => {
    const base = { bookingId: '11111111-1111-4111-8111-111111111111', rating: 5 };
    expect(createReviewSchema.safeParse({ body: { ...base, tipCents: 0 } }).success).toBe(true);
    expect(createReviewSchema.safeParse({ body: { ...base, tipCents: 20 } }).success).toBe(false);
    expect(createReviewSchema.safeParse({ body: { ...base, tipCents: 500 } }).success).toBe(true);
  });

  it('starts a captured-at-once intent for the review tip', async () => {
    const out = await startTipPayment('client', 'b1');
    expect(out).toEqual({
      clientSecret: 'secret_pi_1',
      customerId: 'cus_client',
      customerEphemeralKeySecret: 'ek_cus_client',
      amountCents: 1000,
      currency: 'usd',
    });
    expect(createPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 1000, customerId: 'cus_client', captureMethod: 'automatic', metadata: expect.objectContaining({ kind: 'tip' }), idempotencyKey: 'b1:tip:1000' }),
    );
  });

  it('refuses strangers, unreleased bookings, no tip and a tip already paid', async () => {
    await expect(startTipPayment('other', 'b1')).rejects.toMatchObject({ statusCode: 404 });
    db.booking.findUnique.mockResolvedValueOnce({ ...BOOKING, status: 'DELIVERED' });
    await expect(startTipPayment('client', 'b1')).rejects.toMatchObject({ code: 'TIP_NOT_ALLOWED' });
    db.review.findUnique.mockResolvedValueOnce({ tipCents: 0 });
    await expect(startTipPayment('client', 'b1')).rejects.toMatchObject({ code: 'NO_TIP' });
    db.ledgerEntry.findFirst.mockResolvedValueOnce({ id: 'x' });
    await expect(startTipPayment('client', 'b1')).rejects.toMatchObject({ code: 'TIP_ALREADY_PAID' });
    expect(createPaymentIntent).not.toHaveBeenCalled();
  });

  describe('adding and changing a tip that is not paid', () => {
    let row: { tipCents: number; tipPaymentIntentId: string | null };
    beforeEach(() => {
      row = { tipCents: 0, tipPaymentIntentId: null };
      db.review.findUnique.mockImplementation(async () => ({ ...row }));
      db.review.update.mockImplementation(async ({ data }: any) => Object.assign(row, data));
      db.ledgerEntry.findFirst.mockImplementation(async () => h.ledger.find((l) => l.kind === 'TIP') ?? null);
      // One at a time, like the row lock; a failed one leaves the row as it was.
      let last: Promise<unknown> = Promise.resolve();
      db.$transaction.mockImplementation((cb: any) => {
        const run = last.then(async () => {
          const before = { ...row };
          try {
            return await cb(db);
          } catch (e) {
            row = before;
            throw e;
          }
        });
        last = run.catch(() => undefined);
        return run;
      });
    });

    it('a tip is saved on the review; a retry gets the same payment', async () => {
      const a = await startTipPayment('client', 'b1', 500);
      expect(await startTipPayment('client', 'b1', 500)).toEqual(a);
      expect(await startTipPayment('client', 'b1')).toEqual(a);
      expect(row).toMatchObject({ tipCents: 500, tipPaymentIntentId: 'pi_1' });
      expect(createPaymentIntent).toHaveBeenCalledTimes(1);
      expect(cancel).not.toHaveBeenCalled();
    });

    it('another amount cancels the unfinished payment first, also when going back to the first amount', async () => {
      for (const cents of [500, 1000, 500]) {
        expect(await startTipPayment('client', 'b1', cents)).toMatchObject({ amountCents: cents, clientSecret: `secret_${row.tipPaymentIntentId}` });
        expect(live()).toEqual([{ status: 'requires_payment_method', amount: cents }]);
        expect(row.tipCents).toBe(cents);
      }
      expect(stripe.intents.size).toBe(3);
      expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(createPaymentIntent.mock.invocationCallOrder[1]);
    });

    it('two amounts at once leave one payable payment, the one on the review', async () => {
      await Promise.all([startTipPayment('client', 'b1', 500), startTipPayment('client', 'b1', 1000)]);
      expect(live()).toHaveLength(1);
      expect(stripe.intents.get(row.tipPaymentIntentId!)).toEqual({ status: 'requires_payment_method', amount: row.tipCents });
    });

    it('a tip that was paid meanwhile is recorded and never charged again', async () => {
      await startTipPayment('client', 'b1', 500);
      stripe.intents.get('pi_1')!.status = 'succeeded';
      await expect(startTipPayment('client', 'b1', 1000)).rejects.toMatchObject({ code: 'TIP_ALREADY_PAID' });
      await expect(startTipPayment('client', 'b1', 1000)).rejects.toMatchObject({ code: 'TIP_ALREADY_PAID' });
      expect(h.ledger.map((l) => [l.kind, l.amountCents])).toEqual([['TIP', 500], ['TRANSFER', 500]]);
      expect(row.tipCents).toBe(500);
      expect(stripe.intents.size).toBe(1);
    });

    it('paid in the moment of the cancel: no second payment', async () => {
      await startTipPayment('client', 'b1', 500);
      cancel.mockImplementationOnce(async (id) => {
        stripe.intents.get(id)!.status = 'succeeded';
        throw new Error('already succeeded');
      });
      await expect(startTipPayment('client', 'b1', 1000)).rejects.toMatchObject({ code: 'TIP_ALREADY_PAID' });
      expect(stripe.intents.size).toBe(1);
    });

    it('a payment on its way, or a cancel that fails, keeps the first amount and makes no new payment', async () => {
      await startTipPayment('client', 'b1', 500);
      stripe.intents.get('pi_1')!.status = 'processing';
      await expect(startTipPayment('client', 'b1', 1000)).rejects.toMatchObject({ code: 'TIP_IN_PROGRESS' });
      stripe.intents.get('pi_1')!.status = 'requires_payment_method';
      cancel.mockRejectedValueOnce(new Error('timeout'));
      await expect(startTipPayment('client', 'b1', 1000)).rejects.toThrow('timeout');
      expect(row).toEqual(expect.objectContaining({ tipCents: 500, tipPaymentIntentId: 'pi_1' }));
      expect(stripe.intents.size).toBe(1);
    });

    it('a new payment that fails after the cancel can be tried again', async () => {
      await startTipPayment('client', 'b1', 500);
      createPaymentIntent.mockRejectedValueOnce(new Error('stripe down'));
      await expect(startTipPayment('client', 'b1', 1000)).rejects.toThrow('stripe down');
      expect(live()).toHaveLength(0);
      expect(await startTipPayment('client', 'b1')).toMatchObject({ amountCents: 500 });
      expect(live()).toHaveLength(1);
    });

    it('refuses strangers, other states, no review, a paid tip and a wrong amount', async () => {
      await expect(startTipPayment('other', 'b1', 500)).rejects.toMatchObject({ statusCode: 404 });
      db.booking.findUnique.mockResolvedValueOnce({ ...BOOKING, status: 'REFUNDED' });
      await expect(startTipPayment('client', 'b1', 500)).rejects.toMatchObject({ code: 'TIP_NOT_ALLOWED' });
      db.review.findUnique.mockResolvedValueOnce(null);
      await expect(startTipPayment('client', 'b1', 500)).rejects.toMatchObject({ code: 'NO_TIP' });
      await expect(startTipPayment('client', 'b1', 20)).rejects.toMatchObject({ code: 'TIP_TOO_SMALL' });
      expect(row.tipCents).toBe(0);
      row.tipCents = 500;
      db.ledgerEntry.findFirst.mockResolvedValueOnce({ id: 'x' });
      await expect(startTipPayment('client', 'b1', 500)).rejects.toMatchObject({ code: 'TIP_ALREADY_PAID' });
      expect(createPaymentIntent).not.toHaveBeenCalled();
    });

    it('request validation: whole cents, at least 50, or left out', () => {
      const bookingId = '11111111-1111-4111-8111-111111111111';
      const ok = (body: object) => startTipSchema.safeParse({ body: { bookingId, ...body } }).success;
      expect([ok({}), ok({ tipCents: 50 }), ok({ tipCents: 0 }), ok({ tipCents: 49 }), ok({ tipCents: 99.5 })]).toEqual([true, true, false, false, false]);
    });
  });

  it('webhook writes TIP in and a scheduled TRANSFER out once; the ledger balances', async () => {
    const pi = { id: 'pi_tip', amount: 1000, amount_received: 1000, currency: 'usd', metadata: { kind: 'tip', bookingId: 'b1' } } as any;
    expect(await recordTipPaid(pi, 'evt:1')).toBe(true);
    expect(await recordTipPaid(pi, 'evt:2')).toBe(false); // replay writes nothing
    expect(h.ledger.map((l) => [l.kind, l.amountCents, l.status])).toEqual([
      ['TIP', 1000, 'DONE'],
      ['TRANSFER', 1000, 'SCHEDULED'],
    ]);
    expect(h.ledger[1].userId).toBe('creator');
    expect(bookingBalance(h.ledger).balanced).toBe(true);
  });

  it('a tip fee from config is written as PLATFORM_FEE', async () => {
    db.businessRule.findMany.mockResolvedValue([{ key: 'TIP_FEE_RATE', value: 0.1 }]);
    const pi = { id: 'pi_tip', amount: 2000, amount_received: 2000, currency: 'usd', metadata: { kind: 'tip', bookingId: 'b1' } } as any;
    await recordTipPaid(pi, 'evt:3');
    expect(h.ledger.map((l) => [l.kind, l.amountCents])).toEqual([
      ['TIP', 2000],
      ['PLATFORM_FEE', 200],
      ['TRANSFER', 1800],
    ]);
    expect(bookingBalance(h.ledger).balanced).toBe(true);
  });
});
