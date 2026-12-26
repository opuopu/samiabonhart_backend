import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { runAutoRelease, runExpiry, runPayouts } from '../../src/jobs/bookingJobs';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import * as S from '../../src/modules/Booking/booking.service';
import { creditBalance } from '../../src/modules/Credit/credit.service';
import { bookingBalance } from '../../src/modules/Payment/payment.ledger';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

let provider: ReturnType<typeof makeProvider>;
const calls = (name: string) => provider.calls.filter((c) => c.name === name);
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);

beforeEach(async () => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  await seed(h.db);
});

const book = async (extra: Record<string, unknown> = {}) => {
  const res = await S.requestBooking('client-1', { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'CREATOR_SPOT', agree: true, ...extra } as any);
  // Stripe webhook: card hold confirmed.
  if (res.cardCents > 0) await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
  return res;
};

async function deliveredBooking() {
  const { booking } = await book();
  await S.accept('creator-user-1', booking.id);
  await S.checkIn('creator-user-1', booking.id, row(booking.id).sessionCode);
  await S.deliver('creator-user-1', booking.id, { files: [{ fileUrl: deliveryUrl() }] });
  return booking.id;
}

describe('expiry job', () => {
  it('expires unanswered requests once, voids the hold and returns credit', async () => {
    await h.db.creditEntry.create({ data: { userId: 'client-1', amountCents: 1000, reason: 'gift' } });
    const { booking } = await book({ useCredit: true });
    expect(await runExpiry(inHours(1))).toBe(0); // not due yet
    expect(await runExpiry(inHours(25))).toBe(1);
    expect(await runExpiry(inHours(25))).toBe(0);
    expect(row(booking.id).status).toBe('EXPIRED');
    expect(h.db.bookingEvent.rows.filter((e: any) => e.to === 'EXPIRED')).toHaveLength(1);
    expect(calls('cancel')).toHaveLength(1);
    expect(await creditBalance(h.db, 'client-1')).toBe(1000);
  });
});

describe('auto-release job', () => {
  it('releases 72h after delivery, once', async () => {
    const id = await deliveredBooking();
    expect(await runAutoRelease(inHours(71))).toBe(0);
    expect(await runAutoRelease(inHours(73))).toBe(1);
    expect(await runAutoRelease(inHours(73))).toBe(0);
    expect(row(id).status).toBe('RELEASED');
    const lines = h.db.ledgerEntry.rows.filter((e: any) => e.bookingId === id);
    expect(lines.filter((e: any) => e.kind === 'TRANSFER')).toHaveLength(1);
    expect(bookingBalance(lines).balanced).toBe(true);
  });
  it('skips disputed bookings', async () => {
    const id = await deliveredBooking();
    await S.openDispute('client-1', id, 'problem', { asClientId: 'client-1' });
    expect(await runAutoRelease(inHours(73))).toBe(0);
    expect(row(id).status).toBe('DISPUTED');
  });
});

describe('payout job', () => {
  it('transfers due creator money once', async () => {
    const id = await deliveredBooking();
    await S.approve('client-1', id);
    expect(await runPayouts(inHours(1))).toBe(0); // PAYOUT_DELAY_HOURS = 24
    expect(await runPayouts(inHours(25))).toBe(1);
    expect(await runPayouts(inHours(25))).toBe(0);
    expect(calls('transfer')).toHaveLength(1);
    expect(calls('transfer')[0].args).toMatchObject({ destination: 'acct_1', amountCents: 5400, transferGroup: id });
    const t = h.db.ledgerEntry.rows.find((e: any) => e.kind === 'TRANSFER');
    expect(t).toMatchObject({ status: 'DONE', providerRef: expect.stringMatching(/^tr_/) });
  });

  it('a failed transfer goes back to SCHEDULED and is retried with the same key', async () => {
    const id = await deliveredBooking();
    await S.approve('client-1', id);
    const real = provider.transfer;
    provider.transfer = async (a) => {
      provider.calls.push({ name: 'transfer', args: a });
      throw new Error('stripe down');
    };
    expect(await runPayouts(inHours(25))).toBe(0);
    expect(h.db.ledgerEntry.rows.find((e: any) => e.kind === 'TRANSFER').status).toBe('SCHEDULED');
    provider.transfer = real;
    expect(await runPayouts(inHours(25))).toBe(1);
    const keys = calls('transfer').map((c) => c.args.idempotencyKey);
    expect(new Set(keys).size).toBe(1);
  });

  it('a chargeback pauses the payout', async () => {
    const id = await deliveredBooking();
    await S.approve('client-1', id);
    await h.db.ledgerEntry.create({ data: { bookingId: id, kind: 'CHARGEBACK', amountCents: 6000, idempotencyKey: 'evt:x', status: 'DONE' } });
    expect(await runPayouts(inHours(25))).toBe(0);
    expect(calls('transfer')).toHaveLength(0);
  });
});
