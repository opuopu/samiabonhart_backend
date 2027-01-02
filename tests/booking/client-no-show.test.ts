import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { BUSINESS_RULE_DEFAULTS } from '../../src/lib/businessRuleKeys';
import { notify } from '../../src/lib/notify';
import { BOOKING_RULE_DEFAULTS } from '../../src/modules/Booking/booking.constant';
import * as S from '../../src/modules/Booking/booking.service';
import { BookingValidation } from '../../src/modules/Booking/booking.validation';
import { creditBalance } from '../../src/modules/Credit/credit.service';
import { bookingBalance } from '../../src/modules/Payment/payment.ledger';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';
const HERE = { atPlace: true };
const MIN = 60_000;
let provider: ReturnType<typeof makeProvider>;

beforeEach(() => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  vi.mocked(notify).mockClear();
});

const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const ledger = (id: string) => h.db.ledgerEntry.rows.filter((e: any) => e.bookingId === id);
const kinds = (id: string) => Object.fromEntries(ledger(id).filter((e: any) => !e.idempotencyKey.endsWith(':card_hold')).map((e: any) => [e.kind, e.amountCents]));
const refunds = () => provider.calls.filter((c) => c.name === 'refund');
/** Minutes after the start of the booking. */
const after = (id: string, minutes: number) => new Date(row(id).startsAt.getTime() + minutes * MIN);

async function accepted(opts: { credit?: number; now?: boolean } = {}) {
  await seed(h.db);
  if (opts.credit) await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: opts.credit, reason: 'gift' } });
  if (opts.now) Object.assign(h.db.creatorProfile.rows[0], { online: true, availableUntil: inHours(2) });
  const res = await S.requestBooking(CLIENT, {
    offerId: 'offer-1',
    ...(opts.now ? { kind: 'NOW' } : { startsAt: inHours(10).toISOString() }),
    whereKind: 'MY_LOCATION', placeText: 'Cafe Rio',
    agree: true,
    useCredit: !!opts.credit,
  } as any);
  if (res.cardCents > 0) await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
  await S.accept(CREATOR, res.booking.id, new Date(), opts.now ? { arrivalMinutes: 30 } : {});
  return res.booking.id;
}

/** Runs `first` right before the next transaction starts, after its caller already read the booking. */
function beforeNextTx(first: () => Promise<unknown>) {
  const real = h.db.$transaction;
  h.db.$transaction = async (fn: any) => {
    h.db.$transaction = real;
    await first();
    return real(fn);
  };
}

function expectPaidInFullOnce(id: string) {
  expect(row(id)).toMatchObject({ status: 'CANCELLED_BY_CLIENT', cancelTier: 'NO_SHOW', cancelledBy: CREATOR });
  expect(refunds()).toHaveLength(0);
  expect(ledger(id).filter((e: any) => e.kind === 'TRANSFER')).toHaveLength(1);
  expect(kinds(id)).toMatchObject({ PLATFORM_FEE: 600, TRANSFER: 5400, RELEASE: 6000 });
  expect(bookingBalance(ledger(id))).toEqual({ inCents: 6000, outCents: 6000, balanced: true });
}

describe('client no-show', () => {
  it('pays the creator in full less the fee, refunds nothing and keeps the proof', async () => {
    const id = await accepted();
    const out = await S.markClientNoShow(CREATOR, id, HERE, after(id, 15));
    expect(out).toEqual({ priceCents: 6000, feeCents: 600, payoutCents: 5400 });
    expectPaidInFullOnce(id);
    expect(kinds(id)).toEqual({ CHARGE: 6000, HOLD: 6000, PLATFORM_FEE: 600, TRANSFER: 5400, RELEASE: 6000 });
    expect(ledger(id).find((e: any) => e.kind === 'TRANSFER')).toMatchObject({ userId: CREATOR, status: 'SCHEDULED' });
    const event = h.db.bookingEvent.rows.at(-1);
    expect(event).toMatchObject({ bookingId: id, from: 'ACCEPTED', to: 'CANCELLED_BY_CLIENT', actorId: CREATOR, meta: { clientNoShow: true, atPlace: true } });
    expect(h.db.creatorProfile.rows[0]).toMatchObject({ completedCount: 0, cancelCount: 0 });
  });

  it('tells both sides, the client with the way to support, and posts a chat note', async () => {
    const id = await accepted();
    vi.mocked(notify).mockClear();
    await S.markClientNoShow(CREATOR, id, HERE, after(id, 15));
    const sent = vi.mocked(notify).mock.calls.filter((c) => c[1] === 'payment.client_no_show');
    expect(sent.map((c) => c[0]).sort()).toEqual([CLIENT, CREATOR].sort());
    expect(sent.find((c) => c[0] === CLIENT)?.[3].body).toContain('contact support from Help');
    expect(vi.mocked(notify).mock.calls.some((c) => c[1] === 'booking.cancelled')).toBe(false);
    expect(h.db.message.rows.some((m: any) => m.system && m.body.includes('no-show'))).toBe(true);
  });

  it('works from on the way, and with part or all of the price paid by credit', async () => {
    const part = await accepted({ credit: 1000 });
    await S.onTheWay(CREATOR, part);
    await S.markClientNoShow(CREATOR, part, HERE, after(part, 20));
    expectPaidInFullOnce(part);
    expect(kinds(part)).toMatchObject({ CHARGE: 5000, CREDIT_SPEND: 1000 });
    expect(await creditBalance(h.db, CLIENT)).toBe(0);

    h.db = makeDb();
    const all = await accepted({ credit: 6000 });
    await S.markClientNoShow(CREATOR, all, HERE, after(all, 15));
    expectPaidInFullOnce(all);
    expect(kinds(all)).not.toHaveProperty('CHARGE');
  });

  it('is refused one second too early, and follows the business rule', async () => {
    const id = await accepted();
    const early = new Date(after(id, 15).getTime() - 1000);
    await expect(S.markClientNoShow(CREATOR, id, HERE, early)).rejects.toMatchObject({ statusCode: 400 });
    await h.db.businessRule.create({ data: { key: 'CLIENT_NO_SHOW_MINUTES', value: 25 } });
    clearBusinessRuleCache();
    await expect(S.markClientNoShow(CREATOR, id, HERE, after(id, 20))).rejects.toMatchObject({ statusCode: 400 });
    expect(row(id).status).toBe('ACCEPTED');
    expect(BUSINESS_RULE_DEFAULTS.CLIENT_NO_SHOW_MINUTES.value).toBe(15);
    expect(BOOKING_RULE_DEFAULTS.CLIENT_NO_SHOW_MINUTES).toBe(15);
  });

  it('counts a Now booking from the agreed arrival time', async () => {
    const id = await accepted({ now: true });
    expect(row(id).startsAt.getTime()).toBeGreaterThan(Date.now() + 29 * MIN);
    await expect(S.markClientNoShow(CREATOR, id, HERE, after(id, 14))).rejects.toMatchObject({ statusCode: 400 });
    await S.markClientNoShow(CREATOR, id, HERE, after(id, 15));
    expectPaidInFullOnce(id);
  });

  it('is only for the booked creator', async () => {
    const id = await accepted();
    for (const user of [CLIENT, 'stranger']) {
      await expect(S.markClientNoShow(user, id, HERE, after(id, 30))).rejects.toMatchObject({ statusCode: 403 });
    }
  });

  it('needs the at-the-place answer', async () => {
    const id = await accepted();
    for (const body of [{}, { atPlace: false }, { atPlace: 'true' }]) {
      expect(BookingValidation.clientNoShow.safeParse({ body }).success).toBe(false);
      await expect(S.markClientNoShow(CREATOR, id, body, after(id, 30))).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(BookingValidation.clientNoShow.safeParse({ body: HERE }).success).toBe(true);
  });

  it('is refused before accept and after check-in', async () => {
    await seed(h.db);
    const { booking } = await S.requestBooking(CLIENT, { offerId: 'offer-1', startsAt: inHours(10).toISOString(), whereKind: 'CREATOR_SPOT', agree: true } as any);
    await expect(S.markClientNoShow(CREATOR, booking.id, HERE, inHours(11))).rejects.toMatchObject({ statusCode: 409 });
    h.db = makeDb();
    const id = await accepted();
    await S.checkIn(CREATOR, id, row(id).sessionCode);
    await expect(S.markClientNoShow(CREATOR, id, HERE, after(id, 30))).rejects.toMatchObject({ statusCode: 409 });
    expect(row(id).status).toBe('STARTED');
  });

  it('pays once when called twice, in a row or together', async () => {
    const id = await accepted();
    const both = await Promise.allSettled([1, 2].map(() => S.markClientNoShow(CREATOR, id, HERE, after(id, 15))));
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(S.markClientNoShow(CREATOR, id, HERE, after(id, 16))).rejects.toMatchObject({ statusCode: 409 });
    expectPaidInFullOnce(id);
  });

  it('shows the creator the opening time and the amounts, and the client nothing', async () => {
    const id = await accepted();
    const view: any = await S.getBooking(CREATOR, id);
    expect(view.clientNoShow).toEqual({ availableAt: after(id, 15), priceCents: 6000, feeCents: 600, payoutCents: 5400 });
    expect(await S.getBooking(CLIENT, id)).not.toHaveProperty('clientNoShow');
    await S.markClientNoShow(CREATOR, id, HERE, after(id, 15));
    expect(((await S.getBooking(CREATOR, id)) as any).clientNoShow).toBeNull();
    expect(await S.getBooking(CLIENT, id)).toMatchObject({ status: 'CANCELLED_BY_CLIENT', cancelTier: 'NO_SHOW' });
  });
});

describe('races: only the winner moves money', () => {
  const rivals: [string, (id: string) => Promise<unknown>][] = [
    ['client cancel', (id) => S.cancelByClient(CLIENT, id, after(id, 15))],
    ['creator no-show report', (id) => S.reportNoShow(CLIENT, id, after(id, 31))],
    ['creator cancel', (id) => S.cancelByCreator(CREATOR, id)],
  ];

  it.each(rivals)('no-show lands first, %s read the booking before: nothing is refunded', async (_n, rival) => {
    const id = await accepted();
    beforeNextTx(() => S.markClientNoShow(CREATOR, id, HERE, after(id, 15)));
    await expect(rival(id)).rejects.toMatchObject({ statusCode: 409 });
    expectPaidInFullOnce(id);
  });

  it.each(rivals)('%s lands first: the creator is not paid in full', async (_n, rival) => {
    const id = await accepted();
    beforeNextTx(() => rival(id));
    await expect(S.markClientNoShow(CREATOR, id, HERE, after(id, 15))).rejects.toMatchObject({ statusCode: 409 });
    expect(refunds()).toHaveLength(1);
    expect(kinds(id)).not.toHaveProperty('RELEASE');
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
  });

  it('check-in or a new start time lands first: refused', async () => {
    const id = await accepted();
    beforeNextTx(() => S.checkIn(CREATOR, id, row(id).sessionCode));
    await expect(S.markClientNoShow(CREATOR, id, HERE, after(id, 15))).rejects.toMatchObject({ statusCode: 409 });

    h.db = makeDb();
    const moved = await accepted();
    const at = after(moved, 15);
    beforeNextTx(async () => { row(moved).startsAt = inHours(40); });
    await expect(S.markClientNoShow(CREATOR, moved, HERE, at)).rejects.toMatchObject({ statusCode: 409 });
    expect(row(moved).status).toBe('ACCEPTED');
    expect(kinds(moved)).not.toHaveProperty('TRANSFER');
  });

  it('a refund that fails at Stripe leaves the booking open and can be tried again', async () => {
    const id = await accepted();
    const refund = provider.refund;
    provider.refund = async () => { throw new Error('stripe unavailable'); };
    await expect(S.cancelByClient(CLIENT, id)).rejects.toThrow('stripe unavailable');
    expect(row(id).status).toBe('ACCEPTED');
    provider.refund = refund;
    await S.cancelByClient(CLIENT, id);
    expect(refunds().map((c) => c.args.idempotencyKey)).toEqual([`${id}:settle:refund`]);
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
  });
});
