import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  booking: { findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn() },
  creatorProfile: { findUnique: vi.fn() },
  user: { findUnique: vi.fn() },
  ledgerEntry: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn(), groupBy: vi.fn() },
  review: { findMany: vi.fn() },
}));
const mail = vi.hoisted(() => ({ sendEmail: vi.fn() }));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/email', () => mail);
vi.mock('../src/lib/notify', () => ({ notify: vi.fn() }));

import { bucketWeeks, getEarnings, getPayouts, weekStart } from '../src/modules/Payment/payment.earnings';
import { buildReceipt, emailBookingReceipts, getReceipt, listReceipts, receiptText, TClientTotals, TCreatorTotals } from '../src/modules/Payment/payment.receipts';

const at = (iso: string) => new Date(iso);
let n = 0;
const line = (kind: string, amountCents: number, extra: Record<string, unknown> = {}) => ({
  id: `l${++n}`,
  kind,
  amountCents,
  currency: 'usd',
  status: 'DONE',
  idempotencyKey: `b1:${kind.toLowerCase()}:${n}`,
  userId: null,
  scheduledFor: null,
  createdAt: at('2026-12-02T10:00:00Z'),
  ...extra,
});

const booking = {
  id: 'b1',
  clientId: 'client',
  creatorId: 'c1',
  status: 'RELEASED',
  startsAt: at('2026-12-01T10:00:00Z'),
  createdAt: at('2026-11-30T10:00:00Z'),
  currency: 'usd',
  priceCents: 6000,
};
// Released 60.00 booking (40 card + 20 credit) with a 10.00 tip, 0% tip fee.
const ledger = () => [
  line('HOLD', 4000, { userId: 'client' }),
  line('CHARGE', 4000, { userId: 'client' }),
  line('CREDIT_SPEND', 2000, { userId: 'client' }),
  line('RELEASE', 6000),
  line('PLATFORM_FEE', 600),
  line('TRANSFER', 5400, { userId: 'creator', status: 'DONE' }),
  line('TIP', 1000, { userId: 'client', idempotencyKey: 'b1:tip:charge' }),
  line('TRANSFER', 1000, { userId: 'creator', status: 'SCHEDULED', idempotencyKey: 'b1:tip:transfer' }),
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe('receipts from the ledger (PAY-08)', () => {
  it('client view: card + credit + tip, no hold once captured', () => {
    const r = buildReceipt({ ...booking, title: 'Reels', counterpart: 'Maya' }, ledger() as any, 'client');
    expect(r.totals as TClientTotals).toEqual({ cardCents: 4000, creditCents: 2000, referralDiscountCents: 0, promoDiscountCents: 0, heldCents: 0, releasedHoldCents: 0, tipCents: 1000, refundedCents: 0, creditBackCents: 0, totalCents: 7000 });
    expect(r.lines.map((l) => l.kind)).not.toContain('TRANSFER');
    expect(receiptText(r)).toContain('Total paid: $70.00');
  });

  it('client view: the creator code discount shows, the escrow line for the full price does not', () => {
    const rows = [line('REFERRAL_DISCOUNT', 1000), line('HOLD', 5000, { idempotencyKey: 'b1:card_hold' }), line('CHARGE', 5000), line('HOLD', 6000, { idempotencyKey: 'b1:hold' })];
    const r = buildReceipt({ ...booking, title: null, counterpart: null }, rows as any, 'client');
    expect(r.totals).toMatchObject({ referralDiscountCents: 1000, totalCents: 5000 });
    expect(r.lines.map((l) => [l.kind, l.amountCents])).toEqual([['REFERRAL_DISCOUNT', 1000], ['HOLD', 5000], ['CHARGE', 5000]]);
  });

  it('creator view: session, fee, tip, paid out vs scheduled', () => {
    const r = buildReceipt({ ...booking, title: null, counterpart: null }, ledger() as any, 'creator', 'creator');
    expect(r.totals as TCreatorTotals).toEqual({ sessionCents: 6000, feeCents: 600, tipCents: 1000, payoutCents: 6400, paidOutCents: 5400, scheduledCents: 1000 });
    expect(r.lines.map((l) => l.kind)).not.toContain('CHARGE');
    expect(r.lines.find((l) => l.isTip)?.amountCents).toBe(1000);
  });

  it('refunds and held cards', () => {
    const refunded = [line('CHARGE', 5000), line('REFUND', 2500), line('CREDIT_ISSUE', 500)];
    expect((buildReceipt({ ...booking, status: 'CANCELLED_BY_CLIENT', title: null, counterpart: null }, refunded as any, 'client').totals as TClientTotals).totalCents).toBe(2000);
    const held = [line('HOLD', 5000)];
    expect((buildReceipt({ ...booking, status: 'REQUESTED', title: null, counterpart: null }, held as any, 'client').totals as TClientTotals).heldCents).toBe(5000);
    expect((buildReceipt({ ...booking, status: 'EXPIRED', title: null, counterpart: null }, held as any, 'client').totals as TClientTotals).heldCents).toBe(0);
    const closed = buildReceipt({ ...booking, status: 'EXPIRED', title: null, counterpart: null }, held as any, 'client');
    expect(closed.totals).toMatchObject({ releasedHoldCents: 5000, totalCents: 0 });
    expect(receiptText(closed)).toContain('Card hold released, not charged: $50.00');
    expect(closed.paidAt).toEqual(at('2026-12-02T10:00:00Z'));
    expect(receiptText(closed)).toContain('Session date: Dec 1, 2026\nPayment date: Dec 2, 2026');
  });

  it('only the two parties can read a receipt', async () => {
    db.booking.findUnique.mockResolvedValue({ ...booking, ledger: ledger(), offerTitle: 'Reels', client: { displayName: 'Sam', handle: 'sam' }, creator: { displayName: 'Maya', userId: 'creator' } });
    expect((await getReceipt('client', 'b1')).role).toBe('client');
    expect((await getReceipt('creator', 'b1')).role).toBe('creator');
    await expect(getReceipt('stranger', 'b1')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('list covers client and creator bookings', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1' });
    db.booking.findMany.mockResolvedValue([]);
    db.booking.count.mockResolvedValue(0);
    await listReceipts('creator', { page: 1, limit: 20, skip: 0 });
    const where = db.booking.findMany.mock.calls[0][0].where;
    expect(where.OR).toHaveLength(2);
    expect(where.OR[1]).toMatchObject({ creatorId: 'c1', ledger: { some: { kind: 'TRANSFER', userId: 'creator' } } });
  });

  it('emails both sides on release, only the client on a refund, never a deleted user', async () => {
    db.booking.findUnique.mockImplementation(async (q: any) =>
      q.include ? { ...booking, ledger: ledger(), offer: null, client: null, creator: { displayName: 'Maya', userId: 'creator' } } : booking,
    );
    db.creatorProfile.findUnique.mockResolvedValue({ userId: 'creator' });
    db.user.findUnique.mockImplementation(async ({ where }: any) => ({ email: `${where.id}@x.co`, deletedAt: null }));
    await emailBookingReceipts('b1', 'RELEASED', 0);
    expect(mail.sendEmail.mock.calls.map((c) => c[0].to)).toEqual(['client@x.co', 'creator@x.co']);

    mail.sendEmail.mockClear();
    await emailBookingReceipts('b1', 'CANCELLED_BY_CLIENT', 0);
    expect(mail.sendEmail).not.toHaveBeenCalled();
    await emailBookingReceipts('b1', 'REFUNDED', 3000);
    expect(mail.sendEmail.mock.calls.map((c) => c[0].to)).toEqual(['client@x.co']);

    mail.sendEmail.mockClear();
    db.user.findUnique.mockResolvedValue({ email: 'gone@x.co', deletedAt: new Date() });
    await emailBookingReceipts('b1', 'REFUNDED', 3000);
    expect(mail.sendEmail).not.toHaveBeenCalled();
  });

  it('email failure never throws', async () => {
    db.booking.findUnique.mockRejectedValue(new Error('db down'));
    await expect(emailBookingReceipts('b1', 'RELEASED', 0)).resolves.toBeUndefined();
  });
});

describe('earnings by week (CRTR-08)', () => {
  it('weeks start on Monday UTC', () => {
    expect(weekStart(at('2026-12-06T23:00:00Z')).toISOString()).toBe('2026-11-30T00:00:00.000Z'); // Sunday
    expect(weekStart(at('2026-12-07T01:00:00Z')).toISOString()).toBe('2026-12-07T00:00:00.000Z'); // Monday
  });

  it('buckets sessions, tips, paid out and rating per week', () => {
    const now = at('2026-12-09T12:00:00Z');
    const transfers = [
      { bookingId: 'b1', amountCents: 5400, status: 'DONE', idempotencyKey: 'b1:settle:transfer', createdAt: at('2026-12-08T10:00:00Z') },
      { bookingId: 'b1', amountCents: 1000, status: 'SCHEDULED', idempotencyKey: 'b1:tip:transfer', createdAt: at('2026-12-08T11:00:00Z') },
      { bookingId: 'b2', amountCents: 9000, status: 'DONE', idempotencyKey: 'b2:settle:transfer', createdAt: at('2026-12-01T10:00:00Z') },
    ];
    const ratings = [
      { rating: 5, createdAt: at('2026-12-08T12:00:00Z') },
      { rating: 4, createdAt: at('2026-12-09T12:00:00Z') },
    ];
    const [thisWeek, lastWeek] = bucketWeeks(transfers, ratings, 2, now);
    expect(thisWeek).toEqual({
      weekStart: '2026-12-07T00:00:00.000Z',
      sessions: 1,
      earningsCents: 5400,
      tipsCents: 1000,
      totalCents: 6400,
      paidOutCents: 5400,
      pendingCents: 1000,
      rating: 4.5,
      reviews: 2,
    });
    expect(lastWeek).toMatchObject({ sessions: 1, earningsCents: 9000, rating: null });
  });

  it('getEarnings adds lifetime totals and rating', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1', completedCount: 3, ratingSum: 14, ratingCount: 3, payoutReady: true });
    db.ledgerEntry.findMany.mockResolvedValue([]);
    db.review.findMany.mockResolvedValue([]);
    db.ledgerEntry.groupBy.mockResolvedValue([
      { status: 'DONE', _sum: { amountCents: 10000 } },
      { status: 'SCHEDULED', _sum: { amountCents: 2500 } },
      { status: 'PROCESSING', _sum: { amountCents: 500 } },
    ]);
    const e = await getEarnings('creator', 4, at('2026-12-09T12:00:00Z'));
    expect(e.weeks).toHaveLength(4);
    expect(e.totals).toEqual({ lifetimeCents: 13000, paidOutCents: 10000, pendingCents: 3000, sessions: 3, rating: 4.7, ratingCount: 3 });
  });

  it('payout history lists transfers and bank payouts; 404 without a creator profile', async () => {
    db.creatorProfile.findUnique.mockResolvedValueOnce({ id: 'c1' });
    db.ledgerEntry.findMany
      .mockResolvedValueOnce([{ ...line('TRANSFER', 1000, { idempotencyKey: 'b1:tip:transfer' }), bookingId: 'b1', booking: { id: 'b1', startsAt: booking.startsAt, offerTitle: 'Reels' } }])
      .mockResolvedValueOnce([line('PAYOUT', 5000)]);
    db.ledgerEntry.count.mockResolvedValue(1);
    const p = await getPayouts('creator', { page: 1, limit: 20, skip: 0 });
    expect(p.transfers[0]).toMatchObject({ isTip: true, title: 'Reels', amountCents: 1000 });
    expect(p.bankPayouts[0].amountCents).toBe(5000);
    db.creatorProfile.findUnique.mockResolvedValueOnce(null);
    await expect(getPayouts('client', { page: 1, limit: 20, skip: 0 })).rejects.toMatchObject({ statusCode: 404 });
  });
});
