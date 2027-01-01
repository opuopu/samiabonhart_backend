import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ledger: [] as any[] }));
const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), updateMany: vi.fn() },
  booking: { findUnique: vi.fn() },
  review: { findUnique: vi.fn(), updateMany: vi.fn() },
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

const createPaymentIntent = vi.fn(async (i: any) => ({ id: 'pi_tip', clientSecret: `secret_${i.amountCents}` }));
const BOOKING = { id: 'b1', clientId: 'client', creatorId: 'c1', status: 'RELEASED', currency: 'usd' };

beforeEach(() => {
  vi.clearAllMocks();
  h.ledger = [];
  clearBusinessRuleCache();
  setPaymentProvider({
    createPaymentIntent,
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
      clientSecret: 'secret_1000',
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

  describe('a tip added after a review without one', () => {
    let tipCents = 0;
    beforeEach(() => {
      tipCents = 0;
      db.review.findUnique.mockImplementation(async () => ({ tipCents }));
      db.review.updateMany.mockImplementation(async ({ where, data }: any) => {
        if (where.tipCents !== undefined && where.tipCents !== tipCents) return { count: 0 };
        if (data.tipCents !== undefined) tipCents = data.tipCents;
        return { count: 1 };
      });
    });

    it('is saved on the review and charged through the same path; a retry gets the same payment', async () => {
      expect(await startTipPayment('client', 'b1', 500)).toMatchObject({ amountCents: 500 });
      expect(await startTipPayment('client', 'b1', 500)).toMatchObject({ amountCents: 500 });
      expect(createPaymentIntent.mock.calls.map(([i]) => i.idempotencyKey)).toEqual(['b1:tip:500', 'b1:tip:500']);
    });

    it('two amounts at once: only one is ever charged', async () => {
      const res = await Promise.allSettled([startTipPayment('client', 'b1', 500), startTipPayment('client', 'b1', 1000)]);
      expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(res.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'TIP_AMOUNT_SET' } });
      expect(createPaymentIntent).toHaveBeenCalledTimes(1);
    });

    it('refuses strangers, other states, no review, a paid tip and a wrong amount', async () => {
      await expect(startTipPayment('other', 'b1', 500)).rejects.toMatchObject({ statusCode: 404 });
      db.booking.findUnique.mockResolvedValueOnce({ ...BOOKING, status: 'REFUNDED' });
      await expect(startTipPayment('client', 'b1', 500)).rejects.toMatchObject({ code: 'TIP_NOT_ALLOWED' });
      db.review.findUnique.mockResolvedValueOnce(null);
      await expect(startTipPayment('client', 'b1', 500)).rejects.toMatchObject({ code: 'NO_TIP' });
      await expect(startTipPayment('client', 'b1', 20)).rejects.toMatchObject({ code: 'TIP_TOO_SMALL' });
      expect(tipCents).toBe(0);
      tipCents = 500;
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
