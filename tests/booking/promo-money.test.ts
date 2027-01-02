import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed, table } from './fakes';

// Who gets what back when a booking was paid with card, credit, a promo code or a creator code, for every way a
// booking can end. A discount is Makora's money: the client never gets back more than they gave.

const h = vi.hoisted(() => ({ db: null as any, notify: vi.fn() }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: h.notify }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { AdminService } from '../../src/modules/Admin/admin.service';
import * as S from '../../src/modules/Booking/booking.service';
import { creditBalance, redeemPromo } from '../../src/modules/Credit/credit.service';
import { bookingBalance } from '../../src/modules/Payment/payment.ledger';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';
import { getReceipt, receiptText } from '../../src/modules/Payment/payment.receipts';
import { ReferralService } from '../../src/modules/Referral/referral.service';

const CLIENT = 'client-1';
const MAKER = 'creator-user-1';
const PRICE = 6000;
const CODE = 'HARBOUR';

let provider: ReturnType<typeof makeProvider>;
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const promoRow = () => h.db.promoCode.rows[0];
const ledger = (id: string) => h.db.ledgerEntry.rows.filter((e: any) => e.bookingId === id);
const sum = (id: string, kind: string) => ledger(id).filter((e: any) => e.kind === kind).reduce((n: number, e: any) => n + e.amountCents, 0);
const wallet = (amountCents: number) => h.db.creditEntry.create({ data: { userId: CLIENT, amountCents, remainingCents: amountCents, reason: 'gift' } });
const refundedAtStripe = () => provider.calls.filter((c) => c.name === 'refund').reduce((n, c) => n + c.args.amountCents, 0);

async function setup() {
  h.db = makeDb();
  for (const t of ['subscription', 'violation', 'conversation', 'adminUser', 'invite']) h.db[t] = table(t);
  // The in-memory tables have no joins: add what the receipt and the admin page read.
  const find = h.db.booking.findUnique;
  h.db.booking.findUnique = async (a: any) => {
    const b = await find(a);
    return b && a.include?.ledger
      ? { ...b, ledger: ledger(b.id), client: null, creator: h.db.creatorProfile.rows[0], events: [], messages: [], deliveries: [], reviews: [], reports: [] }
      : b;
  };
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  await seed(h.db, { priceCents: PRICE });
  Object.assign(h.db.user.rows.find((u: any) => u.id === CLIENT), { role: 'CLIENT', handle: 'cleo', createdAt: new Date() });
  Object.assign(h.db.user.rows.find((u: any) => u.id === MAKER), { role: 'BOTH', handle: 'maya.shoots' });
  Object.assign(h.db.creatorProfile.rows[0], { displayName: 'Maya Lopez' });
}

beforeEach(async () => {
  h.notify.mockReset().mockResolvedValue(null);
  await setup();
});

async function book(extra: Record<string, unknown> = {}, startsIn = 72) {
  const res = await S.requestBooking(CLIENT, { offerId: 'offer-1', startsAt: inHours(startsIn).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true, ...extra } as any);
  if (res.cardCents > 0) await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
  return res;
}

type TFunding = { name: string; card: number; credit: number; promo: number; referral: number };
const KINDS: TFunding[] = [
  { name: 'card only', card: 6000, credit: 0, promo: 0, referral: 0 },
  { name: 'promo 100%', card: 0, credit: 0, promo: 6000, referral: 0 },
  { name: 'promo and card', card: 4500, credit: 0, promo: 1500, referral: 0 },
  { name: 'creator code and card', card: 5000, credit: 0, promo: 0, referral: 1000 },
  { name: 'credit', card: 0, credit: 6000, promo: 0, referral: 0 },
  { name: 'credit and card', card: 4000, credit: 2000, promo: 0, referral: 0 },
  { name: 'credit and promo', card: 0, credit: 4500, promo: 1500, referral: 0 },
  { name: 'credit, promo and card', card: 2500, credit: 2000, promo: 1500, referral: 0 },
];

async function request(f: TFunding, startsIn: number) {
  if (f.promo) await h.db.promoCode.create({ data: { code: CODE, amountCents: f.promo, maxUses: 5 } });
  if (f.referral) {
    await h.db.creatorReferralCode.create({ data: { id: 'code-1', creatorId: 'creator-1', code: 'MAYA10' } });
    await ReferralService.redeem(CLIENT, 'MAYA10');
  }
  if (f.credit) await wallet(f.credit);
  const res = await book({ ...(f.promo ? { promoCode: CODE } : {}), useCredit: f.credit > 0 }, startsIn);
  expect(res).toMatchObject({ cardCents: f.card, creditCents: f.credit, promoDiscountCents: f.promo, referralDiscountCents: f.referral });
  return res.booking.id as string;
}
const start = async (id: string) => {
  await S.onTheWay(MAKER, id);
  await S.checkIn(MAKER, id, row(id).sessionCode);
};
const dispute = async (id: string) => {
  await start(id);
  await S.deliver(MAKER, id, { files: [{ fileUrl: deliveryUrl() }] });
  await S.openDispute(CLIENT, id, 'Not what we agreed', { asClientId: CLIENT });
};

type TPath = {
  name: string;
  accepted: boolean;
  startsIn?: number;
  before?: (id: string) => Promise<unknown>;
  end: (id: string) => Promise<unknown>;
  /** Cents back to the client without a discount, and whether a discount lowers it by its share or only caps it. */
  back: number;
  rule: 'share' | 'cap';
  asCredit?: boolean;
  fee: number;
  creator: number;
  /** The promo code may be used again. */
  frees: boolean;
};
const PATHS: TPath[] = [
  { name: 'creator declines', accepted: false, end: (id) => S.decline(MAKER, id), back: 6000, rule: 'share', fee: 0, creator: 0, frees: true },
  { name: 'request expires', accepted: false, end: (id) => S.expireBooking(id, inHours(80)), back: 6000, rule: 'share', fee: 0, creator: 0, frees: true },
  { name: 'client cancels before accept', accepted: false, end: (id) => S.cancelByClient(CLIENT, id), back: 6000, rule: 'share', fee: 0, creator: 0, frees: false },
  { name: 'client cancels early', accepted: true, end: (id) => S.cancelByClient(CLIENT, id), back: 5400, rule: 'share', asCredit: true, fee: 600, creator: 0, frees: false },
  { name: 'client cancels late', accepted: true, startsIn: 24, end: (id) => S.cancelByClient(CLIENT, id), back: 3000, rule: 'share', fee: 300, creator: 2700, frees: false },
  { name: 'creator cancels', accepted: true, end: (id) => S.cancelByCreator(MAKER, id), back: 6000, rule: 'share', fee: 0, creator: 0, frees: true },
  { name: 'creator does not show up', accepted: true, end: (id) => S.reportNoShow(CLIENT, id, inHours(73)), back: 6000, rule: 'share', fee: 0, creator: 0, frees: true },
  { name: 'client does not show up', accepted: true, end: (id) => S.markClientNoShow(MAKER, id, { atPlace: true }, inHours(73)), back: 0, rule: 'cap', fee: 600, creator: 5400, frees: false },
  { name: 'nothing delivered', accepted: true, before: start, end: (id) => S.refundUndelivered(id, { clientId: CLIENT, now: inHours(5000) }), back: 6000, rule: 'cap', fee: 0, creator: 0, frees: true },
  { name: 'dispute, full refund', accepted: true, before: dispute, end: (id) => S.refundBooking(id, { actorId: 'admin-1' }), back: 6000, rule: 'cap', fee: 0, creator: 0, frees: true },
  { name: 'dispute, full refund as credit', accepted: true, before: dispute, end: (id) => S.refundBooking(id, { actorId: 'admin-1', asCredit: true }), back: 6000, rule: 'cap', asCredit: true, fee: 0, creator: 0, frees: true },
  { name: 'dispute, split', accepted: true, before: dispute, end: (id) => S.refundBooking(id, { actorId: 'admin-1', refundCents: 2000 }), back: 2000, rule: 'cap', fee: 400, creator: 3600, frees: false },
  { name: 'dispute, paid out', accepted: true, before: dispute, end: (id) => S.releaseBooking(id, 'admin-1'), back: 0, rule: 'cap', fee: 600, creator: 5400, frees: false },
];

describe.each(PATHS)('$name', (p) => {
  it.each(KINDS)('paid with $name', async (f) => {
    const id = await request(f, p.startsIn ?? 72);
    if (p.accepted) await S.accept(MAKER, id);
    await p.before?.(id);
    await p.end(id);

    const own = f.card + f.credit;
    const client = p.rule === 'share' ? Math.round((p.back * own) / PRICE) : Math.min(p.back, own);
    // Before accept the card was only held: the hold is released and nothing is refunded.
    const card = p.asCredit ? 0 : Math.min(client, f.card);
    const want = { card: p.accepted ? card : 0, credit: client - card, fee: p.fee, creator: p.creator, returned: p.back - client };
    const got = () => ({
      card: sum(id, 'REFUND'), credit: sum(id, 'CREDIT_ISSUE'), fee: sum(id, 'PLATFORM_FEE'), creator: sum(id, 'TRANSFER'),
      returned: sum(id, 'PROMO_RETURN') + sum(id, 'REFERRAL_RETURN'),
    });
    expect(got()).toEqual(want);

    const paid = (p.accepted ? f.card : 0) + f.credit;
    const neverMore = async () => {
      expect(got()).toEqual(want);
      expect(want.card + want.credit).toBeLessThanOrEqual(paid);
      expect(refundedAtStripe()).toBe(want.card);
      expect(await creditBalance(h.db, CLIENT)).toBe(want.credit);
      expect(bookingBalance(ledger(id)).balanced).toBe(true);
    };
    await neverMore();

    const t = (await getReceipt(CLIENT, id)).totals;
    expect(t).toMatchObject({ creditCents: f.credit, promoDiscountCents: f.promo, referralDiscountCents: f.referral, refundedCents: want.card, creditBackCents: want.credit, totalCents: paid - want.card - want.credit });
    expect(await AdminService.bookingDetail(id)).toMatchObject({ paidByClientCents: paid, promoDiscountCents: f.promo, referralDiscountCents: f.referral });

    // A second call, and one that read the booking before the first ended, move nothing.
    const uses = promoRow()?.usedCount;
    await p.end(id).catch(() => undefined);
    await neverMore();
    if (f.promo) {
      expect(uses).toBe(p.frees ? 0 : 1);
      expect(promoRow().usedCount).toBe(uses);
      expect(!!row(id).promoFreedAt).toBe(p.frees);
    }
  });

  it('called twice at the same moment pays once', async () => {
    const f = KINDS[7];
    const id = await request(f, p.startsIn ?? 72);
    if (p.accepted) await S.accept(MAKER, id);
    await p.before?.(id);
    await Promise.allSettled([p.end(id), p.end(id)]);
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
    expect(await creditBalance(h.db, CLIENT)).toBe(sum(id, 'CREDIT_ISSUE'));
    expect(refundedAtStripe()).toBe(sum(id, 'REFUND'));
    expect(sum(id, 'REFUND') + sum(id, 'CREDIT_ISSUE')).toBeLessThanOrEqual(f.card + f.credit);
    expect(promoRow().usedCount).toBe(p.frees ? 0 : 1);
  });
});

describe('the promo code itself', () => {
  const half = () => h.db.promoCode.create({ data: { code: CODE, percent: 50, maxUses: 1 } });

  it('can be used again after the creator cancelled, if it still works', async () => {
    await half();
    const first = (await book({ promoCode: CODE })).booking.id;
    await S.accept(MAKER, first);
    await S.cancelByCreator(MAKER, first);
    const again = await book({ promoCode: CODE });
    expect(again).toMatchObject({ cardCents: 3000, promoDiscountCents: 3000 });
    await S.decline(MAKER, again.booking.id);
    promoRow().expiresAt = inHours(-1);
    await expect(book({ promoCode: CODE })).rejects.toMatchObject({ statusCode: 400, message: 'Promo code has expired' });
  });

  it('stays used after the client cancelled, and is never added to the wallet', async () => {
    await half();
    promoRow().maxUses = null;
    const id = (await book({ promoCode: CODE })).booking.id;
    expect(h.db.creditEntry.rows).toHaveLength(0);
    await S.cancelByClient(CLIENT, id);
    await expect(book({ promoCode: CODE })).rejects.toMatchObject({ statusCode: 400, message: 'You already used this promo code' });
  });

  it('a card that fails gives the code back', async () => {
    await half();
    const id = (await book({ promoCode: CODE })).booking.id;
    await S.cancelUnpaidBooking(`pi_${id}`, 'canceled');
    expect(promoRow().usedCount).toBe(0);
  });

  it('works once per person: wallet or booking, not both', async () => {
    await h.db.promoCode.create({ data: { code: CODE, amountCents: 500 } });
    await redeemPromo(CLIENT, CODE);
    await expect(book({ promoCode: CODE })).rejects.toMatchObject({ statusCode: 400 });
    await setup();
    await h.db.promoCode.create({ data: { code: CODE, amountCents: 500 } });
    await book({ promoCode: CODE });
    await expect(redeemPromo(CLIENT, CODE)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('redeemed credit is the client\'s credit and comes back as credit', async () => {
    await h.db.promoCode.create({ data: { code: CODE, amountCents: 2000 } });
    await redeemPromo(CLIENT, CODE);
    const res = await book({ useCredit: true });
    expect(res).toMatchObject({ cardCents: 4000, creditCents: 2000, promoDiscountCents: 0 });
    await S.accept(MAKER, res.booking.id);
    await S.cancelByCreator(MAKER, res.booking.id);
    expect([sum(res.booking.id, 'REFUND'), await creditBalance(h.db, CLIENT)]).toEqual([4000, 2000]);
  });

  it('tells a client who paid nothing that they were not charged, and hides the discount from the creator', async () => {
    const id = await request(KINDS[1], 72);
    await S.accept(MAKER, id);
    expect(await S.getBooking(CLIENT, id)).toMatchObject({ promoDiscountCents: PRICE, cardCents: 0 });
    expect(h.db.booking.rows.find((b: any) => b.id === id).promoCodeId).toBeTruthy();
    for (const seen of [await S.getBooking(MAKER, id), (await S.listBookings(MAKER, 'creator')).data[0]]) {
      expect(seen).not.toHaveProperty('promoDiscountCents');
      expect(seen).not.toHaveProperty('promoCodeId');
    }
    await S.cancelByCreator(MAKER, id);
    expect(h.notify.mock.calls.find((c) => c[1] === 'booking.cancelled')![3].body).toContain('You were not charged.');
    const text = receiptText(await getReceipt(CLIENT, id));
    expect(text).toContain('Promo code discount, paid by Makora: $60.00');
    expect(text).toContain('Total paid: $0.00');
  });
});

describe('bookings made before promo discounts had their own line', () => {
  /** As it was saved then: the promo went into the wallet and was spent at once. The code was deleted later. */
  async function old(promo: number, credit: number) {
    if (credit) await wallet(credit);
    const id = (await book({ useCredit: credit > 0 })).booking.id as string;
    const at = new Date();
    h.db.ledgerEntry.rows.push({ id: 'p1', bookingId: null, userId: CLIENT, kind: 'CREDIT_ISSUE', amountCents: promo, idempotencyKey: `promo:gone:${CLIENT}`, createdAt: at });
    const spend = ledger(id).find((e: any) => e.kind === 'CREDIT_SPEND');
    if (spend) Object.assign(spend, { amountCents: credit + promo, createdAt: new Date(at.getTime() + 6) });
    else h.db.ledgerEntry.rows.push({ id: 's1', bookingId: id, userId: CLIENT, kind: 'CREDIT_SPEND', amountCents: promo, idempotencyKey: `${id}:credit_spend`, createdAt: new Date(at.getTime() + 6) });
    return id;
  }

  it('an open one gives back only what the client paid', async () => {
    const id = await old(1500, 2000);
    await S.accept(MAKER, id);
    expect(sum(id, 'CHARGE')).toBe(2500);
    await S.cancelByCreator(MAKER, id);
    expect([sum(id, 'REFUND'), sum(id, 'CREDIT_ISSUE'), sum(id, 'PROMO_RETURN')]).toEqual([2500, 2000, 1500]);
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
  });

  it('a closed one shows the discount, not a payment', async () => {
    const id = await old(PRICE, 0);
    Object.assign(row(id), { status: 'CANCELLED_BY_CREATOR' });
    h.db.ledgerEntry.rows.push({ id: 'c1', bookingId: id, userId: CLIENT, kind: 'CREDIT_ISSUE', amountCents: PRICE, idempotencyKey: `${id}:settle:credit`, createdAt: new Date() });
    expect(await AdminService.bookingDetail(id)).toMatchObject({ paidByClientCents: 0, promoDiscountCents: PRICE });
    const r = await getReceipt(CLIENT, id);
    expect(r.totals).toMatchObject({ creditCents: 0, promoDiscountCents: PRICE, creditBackCents: PRICE, totalCents: 0 });
    expect(r.lines.map((l) => l.kind)).toContain('PROMO_DISCOUNT');
  });
});
