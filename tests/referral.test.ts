import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed, table } from './booking/fakes';

// ADR-0021: creator referral codes, the discount Makora pays, and where the signup came from.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, notify: vi.fn() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: h.notify }));

import app from '../src/app';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import * as S from '../src/modules/Booking/booking.service';
import { pct, quoteCancellation, settle, splitPrice, totalPaid } from '../src/modules/Booking/booking.money';
import { acceptChatOffer } from '../src/modules/ChatOffer/chatOffer.accept';
import { creditBalance } from '../src/modules/Credit/credit.service';
import { redeemInvite } from '../src/modules/Invite/invite.service';
import { bookingBalance } from '../src/modules/Payment/payment.ledger';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';
import { getReceipt, receiptText } from '../src/modules/Payment/payment.receipts';
import { codeName, ensureMissingReferralCodes, ensureReferralCode } from '../src/modules/Referral/referral.code';
import { ReferralService } from '../src/modules/Referral/referral.service';
import { markSignupSource } from '../src/modules/Referral/signupSource';

const CLIENT = 'client-1';
const MAKER = 'creator-user-1';
const CODE = 'MAYA10';

let provider: ReturnType<typeof makeProvider>;
const user = (id: string) => h.db.user.rows.find((u: any) => u.id === id);
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const codeRow = () => h.db.creatorReferralCode.rows[0];
const ledger = (id: string) => h.db.ledgerEntry.rows.filter((e: any) => e.bookingId === id);
const sum = (id: string, kind: string) => ledger(id).filter((e: any) => e.kind === kind).reduce((n: number, e: any) => n + e.amountCents, 0);
const calls = (name: string) => provider.calls.filter((c) => c.name === name);
const setRule = async (key: string, value: unknown) => {
  await h.db.businessRule.deleteMany({ where: { key } });
  await h.db.businessRule.create({ data: { key, value } });
  clearBusinessRuleCache();
};
const wallet = (amountCents: number) => h.db.creditEntry.create({ data: { userId: CLIENT, amountCents, remainingCents: amountCents, reason: 'gift' } });
const link = (userId = CLIENT) => ReferralService.redeem(userId, CODE);

async function book(extra: Record<string, unknown> = {}, startsIn = 72) {
  const res = await S.requestBooking(CLIENT, { offerId: 'offer-1', startsAt: inHours(startsIn).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true, ...extra } as any);
  if (res.cardCents > 0) await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
  return res;
}

async function setup(priceCents = 6000) {
  h.db = makeDb();
  for (const t of ['subscription', 'violation', 'block', 'conversation', 'idempotencyKey', 'adminUser', 'invite']) h.db[t] = table(t);
  h.db.$queryRaw = vi.fn(async () => []);
  // The in-memory tables have no joins: add what a receipt reads.
  const findBooking = h.db.booking.findUnique;
  h.db.booking.findUnique = async (a: any) => {
    const b = await findBooking(a);
    return b && a.include?.ledger ? { ...b, ledger: ledger(b.id), client: user(b.clientId), creator: h.db.creatorProfile.rows.find((c: any) => c.id === b.creatorId) } : b;
  };
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  await seed(h.db, { priceCents });
  Object.assign(user(CLIENT), { role: 'CLIENT', handle: 'cleo', createdAt: new Date() });
  Object.assign(user(MAKER), { role: 'BOTH', handle: 'maya.shoots' });
  Object.assign(h.db.creatorProfile.rows[0], { displayName: 'Maya Lopez' });
  await h.db.creatorReferralCode.create({ data: { id: 'code-1', creatorId: 'creator-1', code: CODE } });
}

beforeEach(async () => {
  h.notify.mockReset().mockResolvedValue(null);
  await setup();
});

describe('code', () => {
  it('uses the first name, letters only, 12 at most', () => {
    expect(codeName('Maya Lopez')).toBe('MAYA');
    expect(codeName('José-Luis 3rd')).toBe('JOSELUIS');
    expect(codeName('Bartholomewwwww X')).toBe('BARTHOLOMEWW');
    expect(codeName('美咲', 'misaki_9')).toBe('MISAKI');
    expect(codeName('42', '99')).toBe('MAKORA');
  });

  it('raises the number on a clash and makes one code per creator', async () => {
    const second = { id: 'creator-2', userId: MAKER, displayName: 'Maya Other' };
    const [a, b] = await Promise.all([ensureReferralCode(second), ensureReferralCode(second)]);
    expect([a.code, b.code]).toEqual(['MAYA11', 'MAYA11']);
    expect(h.db.creatorReferralCode.rows).toHaveLength(2);
  });

  it('on server start: approved creators without a code get one, also with two servers at once', async () => {
    const creators = h.db.creatorProfile;
    await creators.create({ data: { id: 'creator-2', userId: 'u-2', displayName: 'Maya Two', status: 'APPROVED' } });
    await creators.create({ data: { id: 'creator-3', userId: 'u-3', displayName: 'Zoe', status: 'APPROVED' } });
    await creators.create({ data: { id: 'creator-4', userId: 'u-4', displayName: 'Ann', status: 'REJECTED' } });
    const find = creators.findMany;
    // No joins in memory: answer "has no code" here.
    creators.findMany = async ({ where: { referralCode, ...where } }: any) => {
      expect(referralCode).toEqual({ is: null });
      return (await find({ where })).filter((c: any) => !h.db.creatorReferralCode.rows.some((r: any) => r.creatorId === c.id));
    };
    await Promise.all([ensureMissingReferralCodes(), ensureMissingReferralCodes()]);
    const codes = () => h.db.creatorReferralCode.rows.map((r: any) => [r.creatorId, r.code]);
    expect(codes()).toEqual([['creator-1', 'MAYA10'], ['creator-2', 'MAYA11'], ['creator-3', 'ZOE10']]);
    codeRow().active = false;
    expect(await ensureMissingReferralCodes()).toBe(0);
    expect(codes()).toHaveLength(3);
    expect(codeRow().active).toBe(false);
    // A database problem never stops the start.
    creators.findMany = async () => { throw new Error('db down'); };
    expect(await ensureMissingReferralCodes()).toBe(0);
  });

  it('mine: made on the first read, with signups and booked', async () => {
    h.db.creatorReferralCode.rows.splice(0);
    const first = await ReferralService.mine(MAKER);
    expect(first).toMatchObject({ code: CODE, active: true, signups: 0, booked: 0, discountCents: 1000, minBookingCents: 4000 });
    expect(first.url).toMatch(/\/c\/maya\.shoots\?code=MAYA10$/);
    await link();
    const { booking } = await book();
    expect(await ReferralService.mine(MAKER)).toMatchObject({ signups: 1, booked: 0 });
    await S.accept(MAKER, booking.id);
    expect(await ReferralService.mine(MAKER)).toMatchObject({ signups: 1, booked: 1 });
    await expect(ReferralService.mine(CLIENT)).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('redeem', () => {
  it('links once, and the same code again is fine', async () => {
    expect(await ReferralService.redeem(CLIENT, ' maya10 ')).toEqual({
      valid: true, creatorId: 'creator-1', creatorName: 'Maya Lopez', handle: 'maya.shoots', discountCents: 1000, minBookingCents: 4000, alreadyLinked: false,
    });
    const at = user(CLIENT).referredAt;
    expect(user(CLIENT)).toMatchObject({ referredByCreatorId: 'creator-1', signupSource: 'CREATOR_CODE' });
    expect(at).toBeInstanceOf(Date);
    expect(await link()).toMatchObject({ alreadyLinked: true });
    expect(user(CLIENT).referredAt).toEqual(at);
  });

  it.each([
    ['unknown code', () => codeRow().code = 'OTHER10'],
    ['switched off', () => codeRow().active = false],
    ['creator not approved', () => h.db.creatorProfile.rows[0].status = 'LEFT'],
    ['creator suspended', () => user(MAKER).suspendedAt = new Date()],
    ['creator deleted', () => user(MAKER).deletedAt = new Date()],
  ])('%s: 404 INVALID_CODE for check and redeem', async (_n, change) => {
    change();
    await expect(link()).rejects.toMatchObject({ statusCode: 404, code: 'INVALID_CODE' });
    await expect(ReferralService.check(CODE)).rejects.toMatchObject({ statusCode: 404, code: 'INVALID_CODE' });
    expect(user(CLIENT).referredByCreatorId).toBeNull();
  });

  it('refuses the own code and a second creator', async () => {
    await expect(link(MAKER)).rejects.toMatchObject({ statusCode: 400, code: 'OWN_CODE' });
    Object.assign(user(CLIENT), { referredByCreatorId: 'creator-9', referredAt: new Date() });
    await expect(link()).rejects.toMatchObject({ statusCode: 409, code: 'ALREADY_REFERRED' });
    expect(user(CLIENT).referredByCreatorId).toBe('creator-9');
  });

  it('an open or accepted booking makes the client not new; one that closed unaccepted does not', async () => {
    const { booking } = await book();
    await expect(link()).rejects.toMatchObject({ statusCode: 409, code: 'NOT_NEW_CLIENT' });
    await S.decline(MAKER, booking.id);
    await expect(link()).resolves.toMatchObject({ alreadyLinked: false });
    const second = await book();
    await S.accept(MAKER, second.booking.id);
    await S.cancelByCreator(MAKER, second.booking.id);
    Object.assign(user(CLIENT), { referredByCreatorId: null, referredAt: null });
    await expect(link()).rejects.toMatchObject({ code: 'NOT_NEW_CLIENT' });
  });

  it('a redeem and a booking at the same moment never give a discount to a client who was not new', async () => {
    const [made, linked] = await Promise.allSettled([book(), link()]);
    expect(made.status).toBe('fulfilled');
    const b = h.db.booking.rows[0];
    if (linked.status === 'rejected') expect(b.referralDiscountCents).toBe(0);
    expect(b.referralDiscountCents).toBe(sum(b.id, 'REFERRAL_DISCOUNT'));
  });
});

describe('signup source', () => {
  it('the first code wins', async () => {
    await markSignupSource(h.db, CLIENT, 'AGENCY_CODE');
    await link();
    expect(user(CLIENT)).toMatchObject({ signupSource: 'AGENCY_CODE', referredByCreatorId: 'creator-1' });
  });

  it('a friend invite sets FRIEND_INVITE', async () => {
    await setRule('INVITE_NEW_USER_DAYS', 7);
    await setRule('INVITE_CREDIT_CENTS', 500);
    await h.db.invite.create({ data: { code: 'FRIEND22', inviterId: MAKER } });
    await redeemInvite(CLIENT, 'friend22');
    expect(user(CLIENT).signupSource).toBe('FRIEND_INVITE');
    await link();
    expect(user(CLIENT).signupSource).toBe('FRIEND_INVITE');
  });
});

describe('who gets the discount', () => {
  it('first booking: the card pays less, fee and creator share stay on the full price', async () => {
    await link();
    const res = await book();
    expect(res).toMatchObject({ cardCents: 5000, creditCents: 0, referralDiscountCents: 1000, booking: { referralDiscountCents: 1000, cardCents: 5000 } });
    expect(calls('createPaymentIntent')[0].args.amountCents).toBe(5000);
    expect(row(res.booking.id)).toMatchObject({ priceCents: 6000, platformFeeCents: 600, creatorCents: 5400, referralDiscountCents: 1000 });
    expect(await S.getPaymentSecret(CLIENT, res.booking.id).catch((e) => e)).toMatchObject({ statusCode: 409 }); // hold confirmed
    expect((await S.listBookings(CLIENT, 'client')).data[0]).toMatchObject({ cardCents: 5000, referralDiscountCents: 1000 });
    await S.accept(MAKER, res.booking.id);
    for (const view of [await S.getBooking(MAKER, res.booking.id), (await S.listBookings(MAKER, 'creator')).data[0]]) {
      expect(view).not.toHaveProperty('referralDiscountCents');
      expect(view).not.toHaveProperty('cardCents');
    }
  });

  it('the payment sheet can be opened again for the same amount', async () => {
    await link();
    const res = await S.requestBooking(CLIENT, { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true } as any);
    expect(await S.getPaymentSecret(CLIENT, res.booking.id)).toMatchObject({ cardCents: 5000 });
  });

  it('only once; a request that closed unaccepted gives it back', async () => {
    await link();
    const quote = () => ReferralService.quote(CLIENT, { creatorId: 'creator-1', priceCents: 6000 });
    expect(await quote()).toEqual({ discountCents: 1000, minBookingCents: 4000, reason: null });
    const one = await book();
    expect(await quote()).toEqual({ discountCents: 0, minBookingCents: 4000, reason: 'NOT_ELIGIBLE' });
    await S.decline(MAKER, one.booking.id);
    const two = await book();
    expect(two.referralDiscountCents).toBe(1000);
    await S.accept(MAKER, two.booking.id);
    await S.cancelByClient(CLIENT, two.booking.id);
    expect((await book()).referralDiscountCents).toBe(0);
  });

  it('minimum price, code off, other creator, no link, rule at 0', async () => {
    const ask = (over: object = {}) => ReferralService.quote(CLIENT, { creatorId: 'creator-1', priceCents: 4000, ...over });
    expect((await ask()).reason).toBe('NOT_ELIGIBLE');
    await link();
    expect((await ask()).discountCents).toBe(1000);
    expect(await ask({ priceCents: 3999 })).toMatchObject({ discountCents: 0, reason: 'BELOW_MINIMUM' });
    expect((await ask({ creatorId: 'creator-2' })).reason).toBe('NOT_ELIGIBLE');
    codeRow().active = false;
    expect((await ask()).reason).toBe('NOT_ELIGIBLE');
    expect((await book()).referralDiscountCents).toBe(0);
    codeRow().active = true;
    h.db.booking.rows.splice(0);
    await setRule('REFERRAL_DISCOUNT_CENTS', 0);
    expect((await ask()).reason).toBe('NOT_ELIGIBLE');
    await setRule('REFERRAL_DISCOUNT_CENTS', 10.5); // not whole cents: the default is used
    expect((await ask()).discountCents).toBe(1000);
  });

  it('switching the code off does not touch a booking already made', async () => {
    await link();
    const { booking } = await book();
    codeRow().active = false;
    await S.accept(MAKER, booking.id);
    expect(sum(booking.id, 'CHARGE')).toBe(5000);
  });

  it('a promo code is not combined, and leaves the referral unused', async () => {
    await link();
    await h.db.promoCode.create({ data: { code: 'SAVE5', amountCents: 500 } });
    const res = await book({ promoCode: 'SAVE5' });
    expect(res).toMatchObject({ referralDiscountCents: 0, creditCents: 0, promoDiscountCents: 500, cardCents: 5500 });
    await S.accept(MAKER, res.booking.id);
    await S.cancelByCreator(MAKER, res.booking.id);
    expect((await book()).referralDiscountCents).toBe(1000);
  });

  it('two bookings at once: one discount, and the loser is told with 409 and its intent dropped', async () => {
    await link();
    const { creator, offer } = { creator: h.db.creatorProfile.rows[0], offer: h.db.offer.rows[0] };
    const place = () => S.placeRequest(CLIENT, {
      creator, offer, now: new Date(), prepare: async () => null,
      booking: { kind: 'SCHEDULED', startsAt: inHours(72), expiresAt: inHours(5), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio' },
    });
    const out = await Promise.allSettled([place(), place()]);
    expect(out.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((out.find((o) => o.status === 'rejected') as any).reason).toMatchObject({ statusCode: 409, code: 'AMOUNT_CHANGED' });
    expect(calls('createPaymentIntent')).toHaveLength(2);
    expect(calls('cancel')).toHaveLength(1);
    expect(h.db.booking.rows).toHaveLength(1);
    expect(calls('cancel')[0].args.id).not.toBe(h.db.booking.rows[0].paymentIntentId);
    expect(h.db.ledgerEntry.rows.filter((e: any) => e.kind === 'REFERRAL_DISCOUNT')).toHaveLength(1);
  });

  it('the code goes off while the intent is made: 409, nothing written, credit kept', async () => {
    await link();
    await wallet(2000);
    const create = provider.createPaymentIntent;
    provider.createPaymentIntent = async (args: any) => { codeRow().active = false; return create(args); };
    await expect(book({ useCredit: true })).rejects.toMatchObject({ statusCode: 409, code: 'AMOUNT_CHANGED' });
    expect(h.db.booking.rows).toHaveLength(0);
    expect(calls('cancel')).toHaveLength(1);
    expect(await creditBalance(h.db, CLIENT)).toBe(2000);
  });

  it('asking several creators: only the one who referred the client gives the discount', async () => {
    await link();
    const online = { online: true, availableUntil: inHours(1) };
    Object.assign(h.db.creatorProfile.rows[0], online);
    await h.db.creatorProfile.create({ data: { id: 'creator-2', userId: 'creator-user-2', status: 'APPROVED', payoutReady: true, payoutAccountRef: 'acct_2', ...online } });
    await h.db.offer.create({ data: { id: 'offer-2', creatorId: 'creator-2', mode: 'FORME', priceCents: 6000, currency: 'usd', active: true } });
    const one = await book({ kind: 'NOW', startsAt: undefined });
    const two = await book({ kind: 'NOW', startsAt: undefined, offerId: 'offer-2', groupId: one.booking.groupId });
    expect([one.referralDiscountCents, two.referralDiscountCents]).toEqual([1000, 0]);
    const { group } = await S.getBooking(CLIENT, one.booking.id) as any;
    expect(group.map((g: any) => g.cardCents)).toEqual([5000, 6000]);
    await S.accept(MAKER, one.booking.id, new Date(), { arrivalMinutes: 10 });
    expect(row(two.booking.id).status).toBe('TAKEN');
    expect(sum(one.booking.id, 'CHARGE')).toBe(5000);
  });

  it('chat offers get it too, and the creator is never told', async () => {
    await link();
    Object.assign(user(MAKER), { blueCheck: true, creatorAccessAt: new Date() });
    const chatOffer = await h.db.chatOffer.create({
      data: {
        id: 'chat-1', clientId: CLIENT, creatorId: 'creator-1', title: 'Reel', details: 'One hour', durationMin: 60, format: 'IN_PERSON', priceCents: 6000,
        startsAt: inHours(48), expiresAt: inHours(24),
      },
    });
    const first = await acceptChatOffer(CLIENT, chatOffer.id, {} as any);
    expect(first).toMatchObject({ cardCents: 5000, creditCents: 0, referralDiscountCents: 1000 });
    // A second tap gets the same payment.
    expect(await acceptChatOffer(CLIENT, chatOffer.id, {} as any)).toMatchObject({ cardCents: 5000, creditCents: 0, referralDiscountCents: 1000, booking: { id: first.booking.id } });
    await S.confirmCardHold(`pi_${first.booking.id}`, 5000);
    expect(row(first.booking.id).status).toBe('ACCEPTED');
    expect(sum(first.booking.id, 'CHARGE')).toBe(5000);
    expect(JSON.stringify(h.notify.mock.calls)).not.toContain('referral');
  });
});

// ---------- money on every way a booking can end ----------

type TFunding = { name: string; credit: number; card: number };
const FUNDING: TFunding[] = [
  { name: 'card', credit: 0, card: 5000 },
  { name: 'card and credit', credit: 2000, card: 3000 },
  { name: 'credit', credit: 5000, card: 0 },
];

/** Back to the client: [card, credit]. `ret` goes back to Makora. The rest is fee and creator. */
type TOut = { card: number; credit: number; ret: number; fee: number; creator: number };
const PRICE = 6000;
const OFF = 1000;

const accepted = async (f: TFunding, startsIn = 72) => {
  await link();
  if (f.credit) await wallet(f.credit);
  const { booking, cardCents, creditCents } = await book({ useCredit: f.credit > 0 }, startsIn);
  expect([cardCents, creditCents]).toEqual([f.card, f.credit]);
  return booking.id as string;
};
const running = async (f: TFunding, startsIn = 72) => {
  const id = await accepted(f, startsIn);
  await S.accept(MAKER, id);
  return id;
};
const delivered = async (f: TFunding) => {
  const id = await running(f);
  await S.onTheWay(MAKER, id);
  await S.checkIn(MAKER, id, row(id).sessionCode);
  await S.deliver(MAKER, id, { files: [{ fileUrl: deliveryUrl() }] });
  return id;
};
const disputed = async (f: TFunding) => {
  const id = await delivered(f);
  await S.openDispute(CLIENT, id, 'Not what we agreed', { asClientId: CLIENT });
  return id;
};

async function expectOut(id: string, f: TFunding, out: TOut, captured: boolean) {
  expect(bookingBalance(ledger(id)).balanced).toBe(true);
  expect({
    charge: sum(id, 'CHARGE'), spent: sum(id, 'CREDIT_SPEND'), discount: sum(id, 'REFERRAL_DISCOUNT'),
    card: sum(id, 'REFUND'), credit: sum(id, 'CREDIT_ISSUE'), ret: sum(id, 'REFERRAL_RETURN'), fee: sum(id, 'PLATFORM_FEE'), creator: sum(id, 'TRANSFER'),
  }).toEqual({ charge: captured ? f.card : 0, spent: f.credit, discount: OFF, ...out });
  // The wallet holds only what came back as credit, and the client never gets more than they paid.
  expect(await creditBalance(h.db, CLIENT)).toBe(out.credit);
  expect(out.card + out.credit).toBeLessThanOrEqual((captured ? f.card : 0) + f.credit);
  expect(calls('refund').reduce((n, c) => n + c.args.amountCents, 0)).toBe(out.card);
  const t = (await getReceipt(CLIENT, id)).totals as any;
  expect(t).toMatchObject({ referralDiscountCents: OFF, refundedCents: out.card, creditBackCents: out.credit });
  expect(t.totalCents).toBe((captured ? f.card : 0) + f.credit - out.card - out.credit);
}

describe.each(FUNDING)('money: paid with $name', (f) => {
  const all = { card: 0, credit: f.credit, ret: OFF, fee: 0, creator: 0 };
  const refunded = { ...all, card: f.card };
  const released = { card: 0, credit: 0, ret: 0, fee: 600, creator: 5400 };

  it('declined, expired and cancelled before accept', async () => {
    const ends = {
      decline: (id: string) => S.decline(MAKER, id),
      expire: (id: string) => S.expireBooking(id, inHours(80)),
      cancel: async (id: string) => {
        expect(await S.quoteClientCancel(CLIENT, id)).toMatchObject({ tier: 'BEFORE_ACCEPT', toCardCents: f.card, toCreditCents: f.credit });
        await S.cancelByClient(CLIENT, id);
      },
      stripe: (id: string) => (f.card ? S.cancelUnpaidBooking(`pi_${id}`, 'canceled') : S.decline(MAKER, id)),
    };
    for (const end of Object.values(ends)) {
      await setup();
      const id = await accepted(f);
      await end(id);
      await expectOut(id, f, all, false);
    }
  });

  it('cancelled early: the discount is not turned into credit', async () => {
    const id = await running(f);
    const quote = await S.quoteClientCancel(CLIENT, id);
    expect(quote).toMatchObject({ tier: 'EARLY', toCreditCents: 4500, referralReturnCents: 900 });
    expect(await S.cancelByClient(CLIENT, id)).toEqual(quote);
    await expectOut(id, f, { card: 0, credit: 4500, ret: 900, fee: 600, creator: 0 }, true);
  });

  it('cancelled late', async () => {
    const id = await running(f, 24);
    const quote = await S.quoteClientCancel(CLIENT, id);
    expect(quote.tier).toBe('LATE');
    await S.cancelByClient(CLIENT, id);
    // Half of the $50 they paid, however they paid it.
    const card = Math.min(2500, f.card);
    expect(quote).toMatchObject({ toCardCents: card, toCreditCents: 2500 - card, referralReturnCents: 500 });
    await expectOut(id, f, { card, credit: 2500 - card, ret: 500, fee: 300, creator: 2700 }, true);
  });

  it('creator cancels or does not show up', async () => {
    const id = await running(f);
    await S.cancelByCreator(MAKER, id);
    await expectOut(id, f, refunded, true);
    await setup();
    const other = await running(f);
    await S.reportNoShow(CLIENT, other, inHours(73));
    await expectOut(other, f, refunded, true);
  });

  it('client no-show and release pay the creator from the full price', async () => {
    const id = await running(f);
    await S.markClientNoShow(MAKER, id, { atPlace: true }, inHours(73));
    await expectOut(id, f, released, true);
    await setup();
    const other = await delivered(f);
    await S.approve(CLIENT, other);
    await expectOut(other, f, released, true);
  });

  it('dispute: refund, refund as credit, release and split', async () => {
    const id = await disputed(f);
    await S.refundBooking(id, { actorId: null });
    await expectOut(id, f, refunded, true);

    await setup();
    const credit = await disputed(f);
    await S.refundBooking(credit, { actorId: null, asCredit: true });
    await expectOut(credit, f, { card: 0, credit: 5000, ret: OFF, fee: 0, creator: 0 }, true);

    await setup();
    const won = await disputed(f);
    await S.releaseBooking(won, null);
    await expectOut(won, f, released, true);

    await setup();
    const split = await disputed(f);
    await S.refundBooking(split, { actorId: null, refundCents: 2000 });
    const card = Math.min(2000, f.card);
    await expectOut(split, f, { card, credit: 2000 - card, ret: 0, fee: 400, creator: 3600 }, true);

    // More than they paid: capped, and the creator's part stays as it would be without a discount.
    await setup();
    const high = await disputed(f);
    await S.refundBooking(high, { actorId: null, refundCents: 5500 });
    await expectOut(high, f, { card: f.card, credit: f.credit, ret: 500, fee: 50, creator: 450 }, true);

    await setup();
    const small = await disputed(f);
    await S.refundBooking(small, { actorId: null, refundCents: 500, asCredit: true });
    await expectOut(small, f, { card: 0, credit: 500, ret: 0, fee: 550, creator: 4950 }, true);
  });
});

describe('money: special cases', () => {
  it('a card captured after the request closed gives back only the card part', async () => {
    const id = await accepted(FUNDING[1]);
    provider.failCancel = true;
    provider.piStatus = 'succeeded';
    await S.decline(MAKER, id);
    expect(calls('refund')[0].args.amountCents).toBe(3000);
    await expectOut(id, FUNDING[1], { card: 3000, credit: 2000, ret: OFF, fee: 0, creator: 0 }, true);
  });

  it('discount covers the full price: no card, no credit, the creator is paid in full', async () => {
    for (const end of ['release', 'decline', 'creator cancel', 'early'] as const) {
      await setup(800);
      await setRule('REFERRAL_MIN_BOOKING_CENTS', 0);
      await link();
      await wallet(500);
      const res = await book({ useCredit: true });
      const id = res.booking.id;
      expect(res).toMatchObject({ cardCents: 0, creditCents: 0, referralDiscountCents: 800, clientSecret: null, booking: { paymentPending: false } });
      expect(calls('createPaymentIntent')).toHaveLength(0);
      expect(h.notify.mock.calls.some((c) => c[0] === MAKER && c[1] === 'booking.requested')).toBe(true);
      h.notify.mockClear();
      if (end === 'decline') await S.decline(MAKER, id);
      else {
        await S.accept(MAKER, id);
        if (end === 'creator cancel') await S.cancelByCreator(MAKER, id);
        if (end === 'early') await S.cancelByClient(CLIENT, id);
        if (end === 'release') {
          await S.onTheWay(MAKER, id);
          await S.checkIn(MAKER, id, row(id).sessionCode);
          await S.deliver(MAKER, id, { files: [{ fileUrl: deliveryUrl() }] });
          await S.approve(CLIENT, id);
          expect([sum(id, 'TRANSFER'), sum(id, 'PLATFORM_FEE')]).toEqual([720, 80]);
        }
      }
      expect(bookingBalance(ledger(id)).balanced).toBe(true);
      expect([sum(id, 'REFUND'), sum(id, 'CREDIT_ISSUE')]).toEqual([0, 0]);
      expect(await creditBalance(h.db, CLIENT)).toBe(500);
      expect((await getReceipt(CLIENT, id)).totals).toMatchObject({ heldCents: 0, totalCents: 0, referralDiscountCents: 800 });
      if (end === 'decline' || end === 'creator cancel') {
        expect(h.notify.mock.calls.find((c) => c[0] === CLIENT && /declined|cancelled/.test(c[1]))![3].body).toContain('You were not charged.');
      }
    }
  });

  it('all prices, discounts, rates and card/credit mixes: balanced, fair to both payers, return never above the discount', () => {
    const bad: string[] = [];
    let cases = 0;
    for (const price of [1, 2, 3, 999, 1500, 1501, 4000, 4999, 6000, 7777, 12_345, 50_000]) {
      for (const discountCents of new Set([0, 1, 333, 1000, 2500, price - 1, price].map((d) => Math.min(d, price)))) {
        const own = price - discountCents;
        const mixes = [0, 1, Math.floor(own / 3), own].map((c) => Math.min(c, own)).map((creditCents) => ({ cardCents: own - creditCents, creditCents, discountCents }));
        for (const feeRate of [0, 0.1, 0.155, 1]) {
          for (const rate of [0, 0.01, 0.1, 0.333, 0.5, 0.75, 0.9999, 1]) {
            const rates = { feeRate, lateRefundRate: rate, creditServiceRate: rate };
            const share = (back: number) => Number((2n * BigInt(back) * BigInt(own) + BigInt(price)) / (2n * BigInt(price)));
            const late = pct(price, rate);
            const service = pct(price, rate);
            const split = (kept: number) => [splitPrice(kept, feeRate).platformFeeCents, splitPrice(kept, feeRate).creatorCents];
            // What each way must give: [to the client, fee, creator].
            const ways: [string, (p: (typeof mixes)[0]) => ReturnType<typeof settle>, number, number[]][] = [
              ['BEFORE_ACCEPT', (p) => quoteCancellation('BEFORE_ACCEPT', p, rates), own, [0, 0]],
              ['CREATOR_CANCEL', (p) => quoteCancellation('CREATOR_CANCEL', p, rates), own, [0, 0]],
              ['NO_SHOW', (p) => quoteCancellation('NO_SHOW', p, rates), own, [0, 0]],
              ['EARLY', (p) => quoteCancellation('EARLY', p, rates), share(price - service), [service, 0]],
              ['LATE', (p) => quoteCancellation('LATE', p, rates), share(late), split(price - late)],
              ...[late, price, own, Math.min(own + 1, price)].flatMap((amount) => [false, true].map((asCredit): (typeof ways)[0] => [
                `DISPUTE ${amount} ${asCredit}`, (p) => settle(p, amount, feeRate, asCredit), Math.min(amount, own), split(price - amount),
              ])),
            ];
            for (const [name, run, client, kept] of ways) {
              for (const paid of mixes) {
                const s = run(paid);
                const back = s.referralReturnCents ?? 0;
                cases++;
                const ok =
                  totalPaid(paid) === price
                  && s.toCardCents + s.toCreditCents + s.platformFeeCents + s.toCreatorCents + back === price
                  && s.toCardCents + s.toCreditCents === client
                  && s.platformFeeCents === kept[0] && s.toCreatorCents === kept[1]
                  && s.toCardCents <= paid.cardCents && back <= discountCents
                  && Object.values(s).every((v) => Number.isInteger(v) && v >= 0);
                if (!ok) bad.push(JSON.stringify({ name, paid, rates, s }));
              }
            }
          }
        }
      }
    }
    expect(bad.slice(0, 3)).toEqual([]);
    expect(cases).toBeGreaterThan(50_000);
  });

  it('the receipt names the discount for the client only', async () => {
    const id = await delivered(FUNDING[0]);
    await S.approve(CLIENT, id);
    const mine = await getReceipt(CLIENT, id);
    expect(receiptText(mine)).toContain('Creator code discount, paid by Makora: $10.00');
    expect(receiptText(mine)).toContain('Total paid: $50.00');
    const theirs = await getReceipt(MAKER, id);
    expect(JSON.stringify(theirs)).not.toMatch(/referral/i);
    expect(theirs.totals).toMatchObject({ sessionCents: 6000, feeCents: 600, payoutCents: 5400 });
  });
});

describe('over HTTP', () => {
  const MFA_SINCE = new Date('2026-12-01T10:00:00Z');
  const call = (id: string | null, method: 'get' | 'post' | 'patch' | 'put', path: string, body?: object) => {
    const r = request(app)[method](`/api/v1${path}`);
    if (id) r.set('Authorization', `Bearer ${jwt.sign({ id, mfa: MFA_SINCE.getTime() }, 'test-secret')}`);
    return body ? r.send(body) : r;
  };

  it('check is public; the rest needs a login; input is checked', async () => {
    expect((await call(null, 'get', `/referrals/check?code=${CODE}`)).body.data).toMatchObject({ valid: true, creatorId: 'creator-1', handle: 'maya.shoots' });
    const bad = await call(null, 'get', '/referrals/check?code=NOPE10');
    expect([bad.status, bad.body.code]).toEqual([404, 'INVALID_CODE']);
    expect((await call(null, 'get', '/referrals/check')).status).toBe(400);
    for (const p of ['/referrals/mine', '/referrals/quote?creatorId=creator-1&priceCents=6000']) expect((await call(null, 'get', p)).status).toBe(401);
    expect((await call(null, 'post', '/referrals/redeem', { code: CODE })).status).toBe(401);
    expect((await call(CLIENT, 'post', '/referrals/redeem', { code: CODE })).body.data).toMatchObject({ alreadyLinked: false });
    expect((await call(CLIENT, 'get', '/referrals/quote?creatorId=creator-1&priceCents=6000')).body.data).toEqual({ discountCents: 1000, minBookingCents: 4000, reason: null });
    // The app knows a creator by the user id.
    expect((await call(CLIENT, 'get', `/referrals/quote?creatorId=${h.db.creatorProfile.rows[0].userId}&priceCents=6000`)).body.data.discountCents).toBe(1000);
    expect((await call(CLIENT, 'get', '/referrals/quote?creatorId=creator-1&priceCents=-5')).status).toBe(400);
    expect((await call(MAKER, 'get', '/referrals/mine')).body.data).toMatchObject({ code: CODE, signups: 1 });
  });

  it('check is rate limited', async () => {
    let status = 200;
    for (let i = 0; i < 31 && status !== 429; i++) status = (await call(null, 'get', `/referrals/check?code=${CODE}`)).status;
    expect(status).toBe(429);
  });

  describe('admin', () => {
    beforeEach(async () => {
      for (const [id, role] of [['boss', 'ADMIN'], ['helper', 'SUPPORT']]) {
        await h.db.user.create({ data: { id, email: `${id}@x.io`, role: 'ADMIN' } });
        await h.db.adminUser.create({ data: { id: `a-${id}`, email: `${id}@x.io`, role, totpEnabledAt: MFA_SINCE } });
      }
      // The in-memory tables have no joins, so add what the admin queries select.
      const { creatorReferralCode: codes, booking, ledgerEntry } = h.db;
      const joined = (c: any) => {
        const p = h.db.creatorProfile.rows.find((x: any) => x.id === c.creatorId);
        return {
          id: c.id, creatorId: c.creatorId, code: c.code, active: c.active,
          creator: {
            userId: p.userId, displayName: p.displayName, user: { handle: user(p.userId).handle },
            _count: { referredClients: h.db.user.rows.filter((u: any) => u.referredByCreatorId === p.id).length },
          },
        };
      };
      const [codeMany, codeUpdate, bookingMany, ledgerMany] = [codes.findMany, codes.update, booking.findMany, ledgerEntry.findMany];
      codes.findMany = async (a: any) => (await codeMany(a)).map(joined);
      codes.update = async (a: any) => joined(await codeUpdate(a));
      booking.findMany = async (a: any) => (await bookingMany(a)).map((b: any) => ({ ...b, client: user(b.clientId) }));
      ledgerEntry.findMany = async (a: any) => (await ledgerMany(a)).map((e: any) => ({ ...e, booking: row(e.bookingId) ?? null }));
    });

    it('lists codes with signups, first bookings and the discount that was not returned', async () => {
      await link();
      const one = await book();
      await S.decline(MAKER, one.booking.id);
      const two = await book();
      await S.accept(MAKER, two.booking.id);
      const r = await call('boss', 'get', '/admin/referrals');
      expect(r.status).toBe(200);
      expect(r.body.meta).toMatchObject({ total: 1, page: 1 });
      expect(r.body.data).toEqual([{
        id: 'code-1', creatorId: 'creator-1', userId: MAKER, displayName: 'Maya Lopez', handle: 'maya.shoots', code: CODE, active: true,
        signups: 1, firstBookings: 1, discountCents: 1000,
      }]);
      expect((await call(CLIENT, 'get', '/admin/referrals')).status).toBeGreaterThanOrEqual(401);
    });

    it('the booking detail tells what the client paid and the discount', async () => {
      const id = await disputed(FUNDING[1]);
      const find = h.db.booking.findUnique;
      h.db.booking.findUnique = async (a: any) => {
        const b = await find(a);
        return b && a.include?.events ? { ...b, events: [], messages: [], deliveries: [], reviews: [], reports: [] } : b;
      };
      const r = await call('helper', 'get', `/admin/bookings/${id}`);
      expect(r.body.data).toMatchObject({ priceCents: 6000, paidByClientCents: 5000, referralDiscountCents: 1000 });
    });

    it('switches a code off, with an audit row; support cannot', async () => {
      expect((await call('helper', 'patch', '/admin/referrals/code-1', { active: false })).status).toBe(403);
      expect((await call('boss', 'patch', '/admin/referrals/code-1', { active: 'no' })).status).toBe(400);
      expect((await call('boss', 'patch', '/admin/referrals/none', { active: false })).status).toBe(404);
      expect(codeRow().active).toBe(true);
      expect((await call('boss', 'patch', '/admin/referrals/code-1', { active: false })).body.data).toMatchObject({ id: 'code-1', active: false });
      expect(codeRow().active).toBe(false);
      expect(h.db.auditLog.rows).toEqual([expect.objectContaining({ adminId: 'a-boss', action: 'REFERRAL_CODE_UPDATE', target: `referral-code:${CODE}`, meta: { active: false } })]);
    });

    it('the two amounts must be whole cents, 0 or more', async () => {
      h.db.businessRule.upsert = async ({ create }: any) => h.db.businessRule.create({ data: create });
      for (const key of ['REFERRAL_DISCOUNT_CENTS', 'REFERRAL_MIN_BOOKING_CENTS']) {
        for (const value of [-1, 10.5, '1000', null, true]) expect((await call('boss', 'put', `/admin/business-rules/${key}`, { value })).status).toBe(400);
        expect((await call('helper', 'put', `/admin/business-rules/${key}`, { value: 0 })).status).toBe(403);
        expect((await call('boss', 'put', `/admin/business-rules/${key}`, { value: 0 })).status).toBe(200);
      }
      expect(h.db.businessRule.rows.filter((r: any) => r.key.startsWith('REFERRAL_')).map((r: any) => r.value)).toEqual([0, 0]);
    });
  });
});
