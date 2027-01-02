import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import * as S from '../../src/modules/Booking/booking.service';
import { creditBalance, redeemPromo } from '../../src/modules/Credit/credit.service';
import { bookingBalance } from '../../src/modules/Payment/payment.ledger';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

let provider: ReturnType<typeof makeProvider>;
const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';

beforeEach(() => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
});

async function book(startsInHours = 72, extra: Record<string, unknown> = {}) {
  const res = await S.requestBooking(CLIENT, {
    offerId: 'offer-1',
    startsAt: inHours(startsInHours).toISOString(),
    whereKind: 'MY_LOCATION',
    placeText: 'Cafe Rio, Main St',
    agree: true,
    ...extra,
  } as any);
  // Stripe webhook: card hold confirmed.
  if (res.cardCents > 0) await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
  return res;
}
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const ledger = (id: string) => h.db.ledgerEntry.rows.filter((e: any) => e.bookingId === id);
const kinds = (id: string) => Object.fromEntries(ledger(id).map((e: any) => [e.kind, e.amountCents]));
const events = (id: string) => h.db.bookingEvent.rows.filter((e: any) => e.bookingId === id).map((e: any) => `${e.from}>${e.to}`);
const calls = (name: string) => provider.calls.filter((c) => c.name === name);

describe('happy path', () => {
  it('request -> accept -> on the way -> check-in -> deliver -> approve', async () => {
    await seed(h.db);
    const { booking, clientSecret, cardCents } = await book();
    expect(clientSecret).toBe('secret');
    expect(cardCents).toBe(6000);
    expect(booking.sessionCode).toMatch(/^\d{4}$/);
    expect(row(booking.id)).toMatchObject({ priceCents: 6000, platformFeeCents: 600, creatorCents: 5400, status: 'REQUESTED' });

    await S.accept(CREATOR, booking.id);
    expect(calls('capture')).toHaveLength(1);
    await S.onTheWay(CREATOR, booking.id);
    await S.checkIn(CREATOR, booking.id, row(booking.id).sessionCode);
    await S.deliver(CREATOR, booking.id, { files: [{ fileUrl: deliveryUrl(), previewUrl: deliveryUrl(2) }] });

    // Client sees only the preview before release.
    const before = await S.getBooking(CLIENT, booking.id);
    expect(before.deliveries[0].fileUrl).toBeNull();

    await S.approve(CLIENT, booking.id);
    expect(row(booking.id).status).toBe('RELEASED');
    expect(events(booking.id)).toEqual([
      'null>REQUESTED', 'REQUESTED>ACCEPTED', 'ACCEPTED>ON_THE_WAY', 'ON_THE_WAY>STARTED', 'STARTED>DELIVERED', 'DELIVERED>RELEASED',
    ]);
    expect(kinds(booking.id)).toEqual({ CHARGE: 6000, HOLD: 6000, PLATFORM_FEE: 600, TRANSFER: 5400, RELEASE: 6000 });
    expect(bookingBalance(ledger(booking.id)).balanced).toBe(true);
    expect(ledger(booking.id).find((e: any) => e.kind === 'TRANSFER').status).toBe('SCHEDULED');
    expect(h.db.creatorProfile.rows[0]).toMatchObject({ completedCount: 1, uniqueClients: 1 });

    const after = await S.getBooking(CLIENT, booking.id);
    expect(after.deliveries[0].fileUrl).toBe(deliveryUrl());
  });
});

describe('request rules', () => {
  it('one active booking per client', async () => {
    await seed(h.db);
    await book();
    await expect(book()).rejects.toMatchObject({ statusCode: 409 });
  });
  it('rejects contact details in the brief', async () => {
    await seed(h.db);
    await expect(book(72, { brief: 'text me on 555 123 4567' })).rejects.toMatchObject({ statusCode: 400 });
  });
  it('rejects past start and self-booking', async () => {
    await seed(h.db);
    await expect(book(-1)).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      S.requestBooking(CREATOR, { offerId: 'offer-1', startsAt: inHours(5).toISOString(), whereKind: 'CREATOR_SPOT', agree: true } as any),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
  it('creator view hides the code and the exact place until accepted', async () => {
    await seed(h.db);
    const { booking } = await book();
    const v = await S.getBooking(CREATOR, booking.id);
    expect(v).not.toHaveProperty('sessionCode');
    expect(v.placeText).toBeNull();
    await S.accept(CREATOR, booking.id);
    expect((await S.getBooking(CREATOR, booking.id)).placeText).toBe('Cafe Rio, Main St');
    await expect(S.getBooking('stranger', booking.id)).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('accept guards', () => {
  it('only the booked creator', async () => {
    await seed(h.db);
    const { booking } = await book();
    await expect(S.accept(CLIENT, booking.id)).rejects.toMatchObject({ statusCode: 403 });
  });
  it('needs ID verified', async () => {
    await seed(h.db, { verified: false });
    const { booking } = await book();
    await expect(S.accept(CREATOR, booking.id)).rejects.toMatchObject({ statusCode: 403 });
  });
  it('needs payout details', async () => {
    await seed(h.db);
    const { booking } = await book();
    h.db.creatorProfile.rows[0].payoutReady = false;
    await expect(S.accept(CREATOR, booking.id)).rejects.toMatchObject({ statusCode: 403 });
  });
  it('not after expiry', async () => {
    await seed(h.db);
    const { booking } = await book();
    await expect(S.accept(CREATOR, booking.id, inHours(25))).rejects.toMatchObject({ statusCode: 409 });
  });
  it('failed capture leaves the request open', async () => {
    await seed(h.db);
    const { booking } = await book();
    provider.failCapture = true;
    await expect(S.accept(CREATOR, booking.id)).rejects.toMatchObject({ statusCode: 402 });
    expect(row(booking.id).status).toBe('REQUESTED');
    // Only the card-hold memo line; no charge was recorded.
    expect(ledger(booking.id).map((e: any) => e.idempotencyKey)).toEqual([`${booking.id}:card_hold`]);
  });
});

describe('denied transitions through the service', () => {
  it('cannot approve, deliver or check in too early; cannot cancel once started', async () => {
    await seed(h.db);
    const { booking } = await book();
    await expect(S.approve(CLIENT, booking.id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(S.checkIn(CREATOR, booking.id, '0000')).rejects.toMatchObject({ statusCode: 409 });
    await S.accept(CREATOR, booking.id);
    await expect(S.accept(CREATOR, booking.id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(S.deliver(CREATOR, booking.id, { files: [] })).rejects.toMatchObject({ statusCode: 409 });
    await S.checkIn(CREATOR, booking.id, row(booking.id).sessionCode); // video-call style: ACCEPTED -> STARTED
    await expect(S.cancelByClient(CLIENT, booking.id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(S.cancelByCreator(CREATOR, booking.id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(S.onTheWay(CREATOR, booking.id)).rejects.toMatchObject({ statusCode: 409 });
  });
  it('declined booking cannot be accepted', async () => {
    await seed(h.db);
    const { booking } = await book();
    await S.decline(CREATOR, booking.id);
    await expect(S.accept(CREATOR, booking.id)).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('check-in code', () => {
  it('locks after 3 wrong tries, even for the right code', async () => {
    await seed(h.db);
    const { booking } = await book();
    await S.accept(CREATOR, booking.id);
    const wrong = row(booking.id).sessionCode === '0000' ? '1111' : '0000';
    await expect(S.checkIn(CREATOR, booking.id, wrong)).rejects.toMatchObject({ statusCode: 400 });
    await expect(S.checkIn(CREATOR, booking.id, wrong)).rejects.toMatchObject({ statusCode: 400 });
    await expect(S.checkIn(CREATOR, booking.id, wrong)).rejects.toMatchObject({ statusCode: 423 });
    await expect(S.checkIn(CREATOR, booking.id, row(booking.id).sessionCode)).rejects.toMatchObject({ statusCode: 423 });
    expect(row(booking.id).checkInLockedAt).toBeInstanceOf(Date);
    expect(row(booking.id).status).toBe('ACCEPTED');
  });
});

describe('cancellations (R5) and ledger balance', () => {
  it('client cancels before accept: hold voided, nothing charged', async () => {
    await seed(h.db);
    const { booking } = await book();
    const res = await S.cancelByClient(CLIENT, booking.id);
    expect(res.tier).toBe('BEFORE_ACCEPT');
    expect(calls('cancel')).toHaveLength(1);
    expect(calls('refund')).toHaveLength(0);
    expect(row(booking.id)).toMatchObject({ status: 'CANCELLED_BY_CLIENT', cancelTier: 'BEFORE_ACCEPT' });
    expect(bookingBalance(ledger(booking.id))).toEqual({ inCents: 0, outCents: 0, balanced: true });
  });

  it('client cancels >= 48h before: credit minus 10%', async () => {
    await seed(h.db);
    const { booking } = await book(72);
    await S.accept(CREATOR, booking.id);
    const quote = await S.quoteClientCancel(CLIENT, booking.id);
    const res = await S.cancelByClient(CLIENT, booking.id);
    expect(quote).toEqual(res);
    expect(res).toMatchObject({ tier: 'EARLY', toCardCents: 0, toCreditCents: 5400, platformFeeCents: 600, toCreatorCents: 0 });
    expect(await creditBalance(h.db, CLIENT)).toBe(5400);
    expect(calls('refund')).toHaveLength(0);
    expect(bookingBalance(ledger(booking.id))).toEqual({ inCents: 6000, outCents: 6000, balanced: true });
  });

  it('client cancels < 48h before: 50% back, creator 45%, Makora 5%', async () => {
    await seed(h.db);
    const { booking } = await book(10);
    await S.accept(CREATOR, booking.id);
    const res = await S.cancelByClient(CLIENT, booking.id);
    expect(res).toMatchObject({ tier: 'LATE', toCardCents: 3000, toCreditCents: 0, platformFeeCents: 300, toCreatorCents: 2700 });
    expect(calls('refund')[0].args).toMatchObject({ amountCents: 3000, idempotencyKey: `${booking.id}:settle:refund` });
    expect(kinds(booking.id)).toMatchObject({ CHARGE: 6000, REFUND: 3000, PLATFORM_FEE: 300, TRANSFER: 2700 });
    expect(bookingBalance(ledger(booking.id)).balanced).toBe(true);
  });

  it('creator cancels: full refund, counts against creator', async () => {
    await seed(h.db);
    const { booking } = await book();
    await S.accept(CREATOR, booking.id);
    await S.cancelByCreator(CREATOR, booking.id);
    expect(calls('refund')[0].args.amountCents).toBe(6000);
    expect(row(booking.id)).toMatchObject({ status: 'CANCELLED_BY_CREATOR', cancelTier: 'CREATOR_CANCEL' });
    expect(h.db.creatorProfile.rows[0].cancelCount).toBe(1);
    expect(bookingBalance(ledger(booking.id)).balanced).toBe(true);
  });

  it('creator no-show: only after start + grace, full refund', async () => {
    await seed(h.db);
    const { booking } = await book(10);
    await S.accept(CREATOR, booking.id);
    await expect(S.reportNoShow(CLIENT, booking.id, inHours(10))).rejects.toMatchObject({ statusCode: 400 });
    await S.reportNoShow(CLIENT, booking.id, inHours(11));
    expect(row(booking.id)).toMatchObject({ status: 'CANCELLED_BY_CREATOR', cancelTier: 'NO_SHOW' });
    expect(calls('refund')[0].args.amountCents).toBe(6000);
    expect(bookingBalance(ledger(booking.id)).balanced).toBe(true);
  });
});

describe('credits and promo codes', () => {
  it('credit pays part; declined booking gives the credit back', async () => {
    await seed(h.db);
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 1000, reason: 'gift' } });
    const { booking, cardCents, creditCents } = await book(72, { useCredit: true });
    expect({ cardCents, creditCents }).toEqual({ cardCents: 5000, creditCents: 1000 });
    expect(calls('createPaymentIntent')[0].args.amountCents).toBe(5000);
    expect(await creditBalance(h.db, CLIENT)).toBe(0);
    await S.decline(CREATOR, booking.id);
    expect(await creditBalance(h.db, CLIENT)).toBe(1000);
    expect(bookingBalance(ledger(booking.id))).toEqual({ inCents: 1000, outCents: 1000, balanced: true });
  });

  it('booking fully paid by credit needs no card and still balances on release', async () => {
    await seed(h.db, { mode: 'TEACH' });
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 7000, reason: 'gift' } });
    const { booking, cardCents } = await book(72, { useCredit: true });
    expect(cardCents).toBe(0);
    expect(calls('createPaymentIntent')).toHaveLength(0);
    await S.accept(CREATOR, booking.id);
    expect(calls('capture')).toHaveLength(0);
    await S.checkIn(CREATOR, booking.id, row(booking.id).sessionCode);
    await S.deliver(CREATOR, booking.id, {}); // teach mode: mark complete, no files
    await S.approve(CLIENT, booking.id);
    expect(bookingBalance(ledger(booking.id))).toEqual({ inCents: 6000, outCents: 6000, balanced: true });
    expect(await creditBalance(h.db, CLIENT)).toBe(1000);
  });

  it('percent promo lowers the card amount and is one use per user', async () => {
    await seed(h.db);
    await h.db.promoCode.create({ data: { code: 'HELLO20', percent: 20, maxUses: 10 } });
    const { booking, cardCents } = await book(72, { promoCode: 'hello20' });
    expect(cardCents).toBe(4800);
    expect(h.db.promoCode.rows[0].usedCount).toBe(1);
    await S.cancelByClient(CLIENT, booking.id);
    await expect(book(72, { promoCode: 'HELLO20' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('fixed promo can be redeemed into the wallet; expired and used-up codes fail', async () => {
    await seed(h.db);
    await h.db.promoCode.create({ data: { code: 'GIFT5', amountCents: 500 } });
    await h.db.promoCode.create({ data: { code: 'OLD', amountCents: 500, expiresAt: inHours(-1) } });
    await h.db.promoCode.create({ data: { code: 'FULL', amountCents: 500, maxUses: 1, usedCount: 1 } });
    expect((await redeemPromo(CLIENT, 'gift5')).balanceCents).toBe(500);
    await expect(redeemPromo(CLIENT, 'GIFT5')).rejects.toMatchObject({ statusCode: 400 });
    await expect(redeemPromo(CLIENT, 'OLD')).rejects.toMatchObject({ statusCode: 400 });
    await expect(redeemPromo(CLIENT, 'FULL')).rejects.toMatchObject({ statusCode: 400 });
    await expect(redeemPromo(CLIENT, 'NOPE')).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('disputes and admin money exits', () => {
  async function delivered() {
    await seed(h.db);
    const { booking } = await book();
    await S.accept(CREATOR, booking.id);
    await S.checkIn(CREATOR, booking.id, row(booking.id).sessionCode);
    await S.deliver(CREATOR, booking.id, { files: [{ fileUrl: deliveryUrl() }] });
    return booking.id;
  }

  it('report pauses payment; client can still approve to release', async () => {
    const id = await delivered();
    await S.openDispute(CLIENT, id, 'Files are blurry', { asClientId: CLIENT });
    expect(row(id).status).toBe('DISPUTED');
    await expect(S.approve(CLIENT, id)).resolves.toBeUndefined(); // DISPUTED -> RELEASED is allowed for approve too
  });

  it('admin refund after dispute', async () => {
    const id = await delivered();
    await S.openDispute(CLIENT, id, 'Not as agreed', { asClientId: CLIENT });
    const s = await S.refundBooking(id, { actorId: 'admin-1', refundCents: 2000 });
    expect(s).toEqual({ toCardCents: 2000, toCreditCents: 0, platformFeeCents: 400, toCreatorCents: 3600 });
    expect(row(id).status).toBe('REFUNDED');
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
  });

  it('refund only from DISPUTED', async () => {
    const id = await delivered();
    await expect(S.refundBooking(id, { actorId: 'admin-1' })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('report window closes after 48h; other users cannot report', async () => {
    const id = await delivered();
    await expect(S.openDispute('stranger', id, 'x', { asClientId: 'stranger' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(S.openDispute(CLIENT, id, 'late', { asClientId: CLIENT, now: inHours(49) })).rejects.toMatchObject({ statusCode: 400 });
    await S.openDispute(CLIENT, id, 'in time', { asClientId: CLIENT, now: inHours(47) });
    expect(row(id).status).toBe('DISPUTED');
  });

  it('for-me delivery needs files', async () => {
    await seed(h.db);
    const { booking } = await book();
    await S.accept(CREATOR, booking.id);
    await S.checkIn(CREATOR, booking.id, row(booking.id).sessionCode);
    await expect(S.deliver(CREATOR, booking.id, {})).rejects.toMatchObject({ statusCode: 400 });
  });
});
