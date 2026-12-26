import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../../src/lib/email', () => ({ sendEmail: vi.fn().mockResolvedValue(true) }));
vi.mock('../../src/modules/Moderation/moderation.service', () => ({ moderateUploads: vi.fn() }));

import { runAutoRelease, runDeliveryReminders, runNoDeliveryRefunds, runPayouts } from '../../src/jobs/bookingJobs';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { notify } from '../../src/lib/notify';
import { AdminService } from '../../src/modules/Admin/admin.service';
import * as X from '../../src/modules/Booking/booking.extension';
import * as S from '../../src/modules/Booking/booking.service';
import { bookingBalance } from '../../src/modules/Payment/payment.ledger';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';
const DAY = 24;
const T0 = new Date('2027-01-02T10:00:00.000Z');
const at = (hours: number) => inHours(hours, T0);
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const ledger = (id: string) => h.db.ledgerEntry.rows.filter((e: any) => e.bookingId === id);
const kinds = (id: string, kind: string) => ledger(id).filter((e: any) => e.kind === kind);
const exts = () => h.db.deliveryExtension.rows;
const sent = (user: string, type: string) => vi.mocked(notify).mock.calls.filter((c) => c[0] === user && c[1] === type);
const flush = () => new Promise((r) => setTimeout(r, 0));
let provider: ReturnType<typeof makeProvider>;
const refunds = () => provider.calls.filter((c) => c.name === 'refund');

beforeEach(async () => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  vi.mocked(notify).mockClear();
  await seed(h.db);
});

/** A booking whose session started at T0, so the first delivery is due T0 + 7 days. */
async function started(opts: { useCredit?: boolean } = {}) {
  const { booking, cardCents } = await S.requestBooking(CLIENT, {
    offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'CREATOR_SPOT', agree: true, useCredit: opts.useCredit,
  } as any);
  if (cardCents > 0) await S.confirmCardHold(`pi_${booking.id}`, cardCents);
  await S.accept(CREATOR, booking.id);
  await S.checkIn(CREATOR, booking.id, row(booking.id).sessionCode, T0);
  return booking.id as string;
}
const ask = (id: string, days: number, now = at(DAY)) => X.requestExtension(CREATOR, id, { newDueAt: new Date(row(id).deliveryDueAt.getTime() + days * 86_400_000).toISOString(), reason: 'The edit takes longer' }, now);
const DUE = at(7 * DAY);

describe('delivery due date', () => {
  it('is set 7 days after the session when files must be delivered', async () => {
    const id = await started();
    expect(row(id).deliveryDueAt).toEqual(DUE);
    const b = await S.getBooking(CLIENT, id);
    expect(b).toMatchObject({ extensions: [], pendingExtension: null, extensionsLeft: 2, extensionsMax: 2, moreTimeLeft: 2, extensionMaxDays: 7 });
    expect(b.deliveryDueAt).toEqual(DUE);
    expect(b.autoRefundAt).toEqual(at(14 * DAY));
    expect((await S.getBooking(CREATOR, id)).deliveryDueAt).toEqual(DUE);
  });

  it('counts from the end of the booked session and follows DELIVERY_DUE_DAYS', async () => {
    h.db.offer.rows[0].durationMin = 90;
    await h.db.businessRule.create({ data: { key: 'DELIVERY_DUE_DAYS', value: 3 } });
    clearBusinessRuleCache();
    const id = await started();
    expect(row(id).deliveryDueAt).toEqual(new Date(T0.getTime() + 90 * 60_000 + 3 * 86_400_000));
  });

  it('is not set for a lesson or a call, and those are never refunded for no delivery', async () => {
    h.db.offer.rows[0].mode = 'TEACH';
    const id = await started();
    expect(row(id).deliveryDueAt).toBeNull();
    expect((await S.getBooking(CLIENT, id)).autoRefundAt).toBeNull();
    await expect(S.refundUndelivered(id, { clientId: CLIENT, now: at(60 * DAY) })).rejects.toMatchObject({ statusCode: 409 });
    await expect(X.requestExtension(CREATOR, id, { newDueAt: at(9 * DAY).toISOString(), reason: 'x' }, at(DAY))).rejects.toMatchObject({ statusCode: 409 });
    expect(await runNoDeliveryRefunds(at(60 * DAY))).toBe(0);
    expect(row(id).status).toBe('STARTED');
  });
});

describe('creator asks for more time', () => {
  it('stores the request and tells the client; the due date does not move yet', async () => {
    const id = await started();
    const out = await ask(id, 3);
    expect(out).toMatchObject({ extensionsLeft: 1, overdue: false });
    expect(out.pendingExtension).toMatchObject({ by: 'CREATOR', status: 'PENDING', reason: 'The edit takes longer', newDueAt: at(10 * DAY), previousDueAt: DUE });
    expect(row(id)).toMatchObject({ deliveryDueAt: DUE, extensionRequests: 1, pendingExtensionId: exts()[0].id, status: 'STARTED' });
    await flush();
    expect(sent(CLIENT, 'booking.extension_requested')).toHaveLength(1);
    expect(sent(CLIENT, 'booking.extension_requested')[0][2]).toMatchObject({ bookingId: id, extensionId: exts()[0].id, newDueAt: at(10 * DAY).toISOString() });
    expect((await S.getBooking(CLIENT, id)).pendingExtension).toMatchObject({ id: exts()[0].id });
  });

  it('only the creator of the booking may ask', async () => {
    const id = await started();
    await expect(X.requestExtension(CLIENT, id, { newDueAt: at(9 * DAY).toISOString(), reason: 'x' }, at(DAY))).rejects.toMatchObject({ statusCode: 403 });
    await expect(X.requestExtension('stranger', id, { newDueAt: at(9 * DAY).toISOString(), reason: 'x' }, at(DAY))).rejects.toMatchObject({ statusCode: 403 });
    expect(exts()).toHaveLength(0);
  });

  it('the new date is after the current one and at most 7 days later', async () => {
    const id = await started();
    await expect(ask(id, 0)).rejects.toMatchObject({ statusCode: 400 });
    await expect(ask(id, -1)).rejects.toMatchObject({ statusCode: 400 });
    await expect(ask(id, 7.01)).rejects.toMatchObject({ statusCode: 400 });
    expect(row(id).extensionRequests).toBe(0);
    await ask(id, 7);
    expect(exts()[0].newDueAt).toEqual(at(14 * DAY));
  });

  it('checks the body: a date and a reason of 1 to 500 characters, no contact details', async () => {
    const ok = (body: unknown) => X.ExtensionValidation.request.safeParse({ body }).success;
    const newDueAt = at(9 * DAY).toISOString();
    expect(ok({ newDueAt, reason: 'More editing' })).toBe(true);
    expect(ok({ newDueAt })).toBe(false);
    expect(ok({ newDueAt, reason: '   ' })).toBe(false);
    expect(ok({ newDueAt, reason: 'x'.repeat(501) })).toBe(false);
    expect(ok({ newDueAt, reason: 'x'.repeat(500) })).toBe(true);
    expect(ok({ newDueAt: 'next week', reason: 'x' })).toBe(false);
    expect(X.ExtensionValidation.moreTime.safeParse({ body: {} }).success).toBe(false);
    const id = await started();
    await expect(X.requestExtension(CREATOR, id, { newDueAt, reason: 'Call me on WhatsApp 555 123 4567' }, at(DAY))).rejects.toMatchObject({ statusCode: 400 });
    expect(exts()).toHaveLength(0);
  });

  it('one open request at a time, also when two arrive at the same moment', async () => {
    const id = await started();
    const out = await Promise.allSettled([ask(id, 2), ask(id, 3)]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(out.find((o) => o.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect(exts()).toHaveLength(1);
    expect(row(id).extensionRequests).toBe(1);
    await expect(ask(id, 2)).rejects.toMatchObject({ statusCode: 409, code: 'EXTENSION_PENDING' });
  });

  it('at most 2 requests per booking, whatever the answers', async () => {
    const id = await started();
    await ask(id, 2);
    await X.answerExtension(CLIENT, id, exts()[0].id, false, at(DAY));
    await ask(id, 2);
    await X.answerExtension(CLIENT, id, exts()[1].id, true, at(DAY));
    await expect(ask(id, 2)).rejects.toMatchObject({ statusCode: 409, code: 'EXTENSIONS_USED' });
    expect(exts()).toHaveLength(2);
    expect((await S.getBooking(CREATOR, id)).extensionsLeft).toBe(0);
  });

  it('not once the due date passed, and not in another status', async () => {
    const id = await started();
    await expect(ask(id, 2, at(7 * DAY))).rejects.toMatchObject({ statusCode: 409, code: 'DELIVERY_OVERDUE' });
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1) }] }, at(DAY));
    await expect(ask(id, 2)).rejects.toMatchObject({ statusCode: 409 });
    expect(exts()).toHaveLength(0);
  });
});

describe('client answers', () => {
  it('accept moves the due date and the auto-refund date, and tells the creator', async () => {
    const id = await started();
    await ask(id, 3);
    const out = await X.answerExtension(CLIENT, id, exts()[0].id, true, at(2 * DAY));
    expect(out).toMatchObject({ pendingExtension: null, extensionsLeft: 1 });
    expect(out.deliveryDueAt).toEqual(at(10 * DAY));
    expect(out.autoRefundAt).toEqual(at(17 * DAY));
    expect(exts()[0]).toMatchObject({ status: 'ACCEPTED', answeredAt: at(2 * DAY) });
    expect(row(id)).toMatchObject({ pendingExtensionId: null, status: 'STARTED' });
    await flush();
    expect(sent(CREATOR, 'booking.extension_accepted')).toHaveLength(1);
    // The old date no longer counts.
    await expect(S.refundUndelivered(id, { clientId: CLIENT, now: at(8 * DAY) })).rejects.toMatchObject({ statusCode: 409, code: 'NOT_OVERDUE' });
    expect(await runNoDeliveryRefunds(at(15 * DAY))).toBe(0);
  });

  it('decline keeps the due date', async () => {
    const id = await started();
    await ask(id, 3);
    const out = await X.answerExtension(CLIENT, id, exts()[0].id, false, at(2 * DAY));
    expect(out.deliveryDueAt).toEqual(DUE);
    expect(exts()[0]).toMatchObject({ status: 'DECLINED' });
    expect(row(id).pendingExtensionId).toBeNull();
    await flush();
    expect(sent(CREATOR, 'booking.extension_declined')).toHaveLength(1);
  });

  it('only the client may answer, once, and only a request of this booking', async () => {
    const id = await started();
    await ask(id, 3);
    const extId = exts()[0].id;
    await expect(X.answerExtension(CREATOR, id, extId, true, at(DAY))).rejects.toMatchObject({ statusCode: 403 });
    await expect(X.answerExtension('stranger', id, extId, true, at(DAY))).rejects.toMatchObject({ statusCode: 403 });
    await expect(X.answerExtension(CLIENT, id, 'nope', true, at(DAY))).rejects.toMatchObject({ statusCode: 404 });
    expect(row(id).deliveryDueAt).toEqual(DUE);
    const both = await Promise.allSettled([X.answerExtension(CLIENT, id, extId, true, at(DAY)), X.answerExtension(CLIENT, id, extId, false, at(DAY))]);
    expect(both.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    await expect(X.answerExtension(CLIENT, id, extId, true, at(DAY))).rejects.toMatchObject({ statusCode: 409, code: 'EXTENSION_CLOSED' });
    await expect(X.answerExtension(CLIENT, id, extId, false, at(DAY))).rejects.toMatchObject({ statusCode: 409 });
  });

  it('a request whose date already passed cannot be accepted', async () => {
    const id = await started();
    await ask(id, 1);
    await expect(X.answerExtension(CLIENT, id, exts()[0].id, true, at(9 * DAY))).rejects.toMatchObject({ statusCode: 409, code: 'EXTENSION_EXPIRED' });
    expect(row(id).deliveryDueAt).toEqual(DUE);
  });

  it('a delivery closes an unanswered request', async () => {
    const id = await started();
    await ask(id, 3);
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1) }] }, at(2 * DAY));
    expect(exts()[0].status).toBe('CLOSED');
    expect(row(id).pendingExtensionId).toBeNull();
    await expect(X.answerExtension(CLIENT, id, exts()[0].id, true, at(3 * DAY))).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('no delivery: full refund', () => {
  it('gives the client everything back; the creator and Makora get nothing', async () => {
    const id = await started();
    const out = await S.refundUndelivered(id, { clientId: CLIENT, now: at(7 * DAY + 1) });
    expect(out).toEqual({ status: 'REFUNDED', toCardCents: 6000, toCreditCents: 0, alreadyRefunded: false });
    expect(row(id).status).toBe('REFUNDED');
    expect(refunds()).toHaveLength(1);
    expect(refunds()[0].args).toMatchObject({ paymentIntentId: `pi_${id}`, amountCents: 6000, idempotencyKey: `${id}:settle:refund` });
    expect(kinds(id, 'REFUND').map((e: any) => e.amountCents)).toEqual([6000]);
    expect(kinds(id, 'TRANSFER')).toHaveLength(0);
    expect(kinds(id, 'PLATFORM_FEE')).toHaveLength(0);
    expect(kinds(id, 'RELEASE')).toHaveLength(0);
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
    expect(await runPayouts(at(60 * DAY))).toBe(0);
    expect(h.db.creatorProfile.rows[0].completedCount).toBe(0);
    const ev = h.db.bookingEvent.rows.find((e: any) => e.bookingId === id && e.to === 'REFUNDED');
    expect(ev).toMatchObject({ from: 'STARTED', actorId: CLIENT, meta: { noDelivery: true, auto: false } });
    await flush();
    expect(sent(CLIENT, 'payment.no_delivery_refund')).toHaveLength(1);
    expect(sent(CREATOR, 'payment.no_delivery_refund')).toHaveLength(1);
    const b = await S.getBooking(CLIENT, id);
    expect(b).toMatchObject({ status: 'REFUNDED', overdue: false, autoRefundAt: null });
  });

  it('returns credit as credit', async () => {
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 2000, remainingCents: 2000, reason: 'promo' } });
    const id = await started({ useCredit: true });
    const paidCredit = kinds(id, 'CREDIT_SPEND').reduce((n: number, e: any) => n + e.amountCents, 0);
    const out = await S.refundUndelivered(id, { clientId: CLIENT, now: at(8 * DAY) });
    expect(out.toCreditCents).toBe(paidCredit);
    expect(out.toCardCents + out.toCreditCents).toBe(6000);
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
  });

  it('only when overdue', async () => {
    const id = await started();
    await expect(S.refundUndelivered(id, { clientId: CLIENT, now: at(7 * DAY - 1) })).rejects.toMatchObject({ statusCode: 409, code: 'NOT_OVERDUE' });
    expect(row(id).status).toBe('STARTED');
    expect(refunds()).toHaveLength(0);
    expect((await S.getBooking(CLIENT, id)).overdue).toBe(false);
  });

  it('only the client may ask', async () => {
    const id = await started();
    await expect(S.refundUndelivered(id, { clientId: CREATOR, now: at(8 * DAY) })).rejects.toMatchObject({ statusCode: 403 });
    await expect(S.refundUndelivered(id, { clientId: 'stranger', now: at(8 * DAY) })).rejects.toMatchObject({ statusCode: 403 });
    expect(refunds()).toHaveLength(0);
  });

  it('is idempotent: asking again, or twice at once, refunds once', async () => {
    const id = await started();
    const both = await Promise.all([
      S.refundUndelivered(id, { clientId: CLIENT, now: at(8 * DAY) }),
      S.refundUndelivered(id, { clientId: CLIENT, now: at(8 * DAY) }),
    ]);
    expect(both.map((o) => o.alreadyRefunded).sort()).toEqual([false, true]);
    const again = await S.refundUndelivered(id, { clientId: CLIENT, now: at(9 * DAY) });
    expect(again).toEqual({ status: 'REFUNDED', toCardCents: 6000, toCreditCents: 0, alreadyRefunded: true });
    expect(await runNoDeliveryRefunds(at(30 * DAY))).toBe(0);
    expect(refunds()).toHaveLength(1);
    expect(kinds(id, 'REFUND')).toHaveLength(1);
    expect(h.db.bookingEvent.rows.filter((e: any) => e.bookingId === id && e.to === 'REFUNDED')).toHaveLength(1);
    await flush();
    expect(sent(CLIENT, 'payment.no_delivery_refund')).toHaveLength(1);
    // A stranger learns nothing from a refunded booking either.
    await expect(S.refundUndelivered(id, { clientId: 'stranger' })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('a failed card refund leaves the booking as it was', async () => {
    const id = await started();
    provider.refund = async () => { throw new Error('stripe down'); };
    await expect(S.refundUndelivered(id, { clientId: CLIENT, now: at(8 * DAY) })).rejects.toThrow('stripe down');
    expect(row(id).status).toBe('STARTED');
    expect(kinds(id, 'REFUND')).toHaveLength(0);
  });

  it('a late delivery is allowed and takes the refund away', async () => {
    const id = await started();
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1) }] }, at(8 * DAY));
    expect(row(id).status).toBe('DELIVERED');
    await expect(S.refundUndelivered(id, { clientId: CLIENT, now: at(9 * DAY) })).rejects.toMatchObject({ statusCode: 409 });
    expect(await runNoDeliveryRefunds(at(30 * DAY))).toBe(0);
    expect(refunds()).toHaveLength(0);
    expect((await S.getBooking(CLIENT, id))).toMatchObject({ overdue: false, autoRefundAt: null });
    // The normal review goes on.
    expect(await runAutoRelease(at(8 * DAY + 73))).toBe(1);
    expect(row(id).status).toBe('RELEASED');
  });

  it('a delivery and a refund at the same moment: one wins, money moves once', async () => {
    const id = await started();
    const out = await Promise.allSettled([
      S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1) }] }, at(8 * DAY)),
      S.refundUndelivered(id, { clientId: CLIENT, now: at(8 * DAY) }),
    ]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(refunds()).toHaveLength(row(id).status === 'REFUNDED' ? 1 : 0);
    expect(['DELIVERED', 'REFUNDED']).toContain(row(id).status);
  });

  it('after a refund nothing else works: no delivery, no approve, no more time, no admin refund', async () => {
    const id = await started();
    await ask(id, 2);
    await S.refundUndelivered(id, { clientId: CLIENT, now: at(8 * DAY) });
    expect(exts()[0].status).toBe('CLOSED');
    await expect(S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1) }] })).rejects.toMatchObject({ statusCode: 409 });
    await expect(S.approve(CLIENT, id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(X.giveMoreTime(CLIENT, id, { newDueAt: at(10 * DAY).toISOString() }, at(8 * DAY))).rejects.toMatchObject({ statusCode: 409 });
    await expect(S.refundBooking(id, { actorId: 'admin' })).rejects.toMatchObject({ statusCode: 409 });
    expect(refunds()).toHaveLength(1);
  });

  it('the admin dispute refund does not work on a session that only started', async () => {
    const id = await started();
    await expect(S.refundBooking(id, { actorId: 'admin' })).rejects.toMatchObject({ statusCode: 409 });
    expect(row(id).status).toBe('STARTED');
  });
});

describe('client gives more time', () => {
  it('sets a new due date up to 7 days from now, at most 2 times', async () => {
    const id = await started();
    const now = at(8 * DAY);
    await expect(X.giveMoreTime(CLIENT, id, { newDueAt: inHours(7 * DAY + 1, now).toISOString() }, now)).rejects.toMatchObject({ statusCode: 400 });
    await expect(X.giveMoreTime(CLIENT, id, { newDueAt: inHours(-1, now).toISOString() }, now)).rejects.toMatchObject({ statusCode: 400 });
    const out = await X.giveMoreTime(CLIENT, id, { newDueAt: inHours(3 * DAY, now).toISOString() }, now);
    expect(out).toMatchObject({ overdue: false, moreTimeLeft: 1 });
    expect(out.deliveryDueAt).toEqual(at(11 * DAY));
    expect(out.extensions).toMatchObject([{ by: 'CLIENT', status: 'ACCEPTED', previousDueAt: DUE, newDueAt: at(11 * DAY) }]);
    await flush();
    expect(sent(CREATOR, 'booking.more_time_given')).toHaveLength(1);

    // Not overdue any more: no refund, no more time.
    await expect(S.refundUndelivered(id, { clientId: CLIENT, now: at(10 * DAY) })).rejects.toMatchObject({ statusCode: 409 });
    await expect(X.giveMoreTime(CLIENT, id, { newDueAt: at(12 * DAY).toISOString() }, at(10 * DAY))).rejects.toMatchObject({ statusCode: 409, code: 'NOT_OVERDUE' });

    await X.giveMoreTime(CLIENT, id, { newDueAt: at(14 * DAY).toISOString() }, at(12 * DAY));
    await expect(X.giveMoreTime(CLIENT, id, { newDueAt: at(16 * DAY).toISOString() }, at(15 * DAY))).rejects.toMatchObject({ statusCode: 409, code: 'MORE_TIME_USED' });
    expect(row(id).moreTimeGrants).toBe(2);
    // The refund is still there.
    expect((await S.refundUndelivered(id, { clientId: CLIENT, now: at(15 * DAY) })).alreadyRefunded).toBe(false);
  });

  it('only the client, and it closes an unanswered request', async () => {
    const id = await started();
    await ask(id, 1);
    const now = at(8 * DAY);
    await expect(X.giveMoreTime(CREATOR, id, { newDueAt: at(9 * DAY).toISOString() }, now)).rejects.toMatchObject({ statusCode: 403 });
    await X.giveMoreTime(CLIENT, id, { newDueAt: at(9 * DAY).toISOString() }, now);
    expect(exts().map((e: any) => [e.by, e.status])).toEqual([['CREATOR', 'CLOSED'], ['CLIENT', 'ACCEPTED']]);
    expect(row(id).pendingExtensionId).toBeNull();
  });

  it('more time and a refund at the same moment: only one happens', async () => {
    const id = await started();
    const now = at(8 * DAY);
    const out = await Promise.allSettled([
      X.giveMoreTime(CLIENT, id, { newDueAt: at(9 * DAY).toISOString() }, now),
      S.refundUndelivered(id, { clientId: CLIENT, now }),
    ]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(refunds()).toHaveLength(row(id).status === 'REFUNDED' ? 1 : 0);
  });
});

describe('jobs', () => {
  it('refunds in full 7 days after the due date when nobody acts, once', async () => {
    const id = await started();
    expect(await runNoDeliveryRefunds(at(14 * DAY - 1))).toBe(0);
    expect(row(id).status).toBe('STARTED');
    expect(await runNoDeliveryRefunds(at(14 * DAY))).toBe(1);
    expect(await runNoDeliveryRefunds(at(14 * DAY + 1))).toBe(0);
    expect(row(id).status).toBe('REFUNDED');
    expect(refunds()).toHaveLength(1);
    expect(kinds(id, 'TRANSFER')).toHaveLength(0);
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
    const ev = h.db.bookingEvent.rows.find((e: any) => e.bookingId === id && e.to === 'REFUNDED');
    expect(ev).toMatchObject({ actorId: null, meta: { noDelivery: true, auto: true } });
    await flush();
    expect(sent(CLIENT, 'payment.no_delivery_refund')).toHaveLength(1);
  });

  it('the automatic refund is refused inside the grace time even when called directly', async () => {
    const id = await started();
    await expect(S.refundUndelivered(id, { auto: true, now: at(10 * DAY) })).rejects.toMatchObject({ statusCode: 409 });
    expect(row(id).status).toBe('STARTED');
  });

  it('more time from the client moves the automatic refund', async () => {
    const id = await started();
    await X.giveMoreTime(CLIENT, id, { newDueAt: at(13 * DAY).toISOString() }, at(8 * DAY));
    expect(await runNoDeliveryRefunds(at(15 * DAY))).toBe(0);
    expect(await runNoDeliveryRefunds(at(20 * DAY))).toBe(1);
  });

  it('reminds the creator 24h before the due date and tells both sides when it passes, once each', async () => {
    const id = await started();
    expect(await runDeliveryReminders(at(5 * DAY))).toBe(0);
    expect(await runDeliveryReminders(at(6 * DAY + 1))).toBe(1);
    expect(await runDeliveryReminders(at(6 * DAY + 2))).toBe(0);
    expect(sent(CREATOR, 'booking.delivery_due_soon')).toHaveLength(1);
    expect(sent(CLIENT, 'booking.delivery_due_soon')).toHaveLength(0);

    expect(await runDeliveryReminders(at(7 * DAY + 1))).toBe(1);
    expect(await runDeliveryReminders(at(7 * DAY + 2))).toBe(0);
    expect(sent(CLIENT, 'booking.delivery_overdue')).toHaveLength(1);
    expect(sent(CLIENT, 'booking.delivery_overdue')[0][2]).toMatchObject({ bookingId: id, autoRefundAt: at(14 * DAY).toISOString() });
    expect(sent(CREATOR, 'booking.delivery_overdue')).toHaveLength(1);

    // A new date gets its own reminders.
    await X.giveMoreTime(CLIENT, id, { newDueAt: at(10 * DAY).toISOString() }, at(8 * DAY));
    expect(await runDeliveryReminders(at(9 * DAY + 1))).toBe(1);
    expect(sent(CREATOR, 'booking.delivery_due_soon')).toHaveLength(2);
  });

  it('no reminders once delivered', async () => {
    const id = await started();
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1) }] }, at(DAY));
    expect(await runDeliveryReminders(at(6 * DAY + 1))).toBe(0);
    expect(await runDeliveryReminders(at(7 * DAY + 1))).toBe(0);
  });
});

describe('new version after a change request', () => {
  const change = { reason: 'MUSIC' as const, details: 'Please use a calmer track' };
  /** Delivered on day 1, change asked on day 2: the new version is due day 9. */
  async function changeAsked() {
    const id = await started();
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1), previewUrl: deliveryUrl(2) }] }, at(DAY));
    await S.requestChange(CLIENT, id, change, at(2 * DAY));
    return id;
  }
  const NEW_DUE = at(9 * DAY);

  it('each change request sets a new due date 7 days later; a delivered booking has no refund date', async () => {
    const id = await started();
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1) }] }, at(DAY));
    expect(await S.getBooking(CLIENT, id)).toMatchObject({ overdue: false, autoRefundAt: null });
    await S.requestChange(CLIENT, id, change, at(2 * DAY));
    expect(row(id)).toMatchObject({ status: 'CHANGES_REQUESTED', deliveryDueAt: NEW_DUE });
    expect((await S.getBooking(CREATOR, id)).autoRefundAt).toEqual(at(16 * DAY));
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(3) }] }, at(3 * DAY));
    await S.requestChange(CLIENT, id, change, at(4 * DAY));
    expect(row(id).deliveryDueAt).toEqual(at(11 * DAY));
  });

  it('the creator can ask for more time and the client answers', async () => {
    const id = await changeAsked();
    await ask(id, 3, at(3 * DAY));
    expect(exts()[0]).toMatchObject({ previousDueAt: NEW_DUE, newDueAt: at(12 * DAY), status: 'PENDING' });
    await X.answerExtension(CLIENT, id, exts()[0].id, true, at(4 * DAY));
    expect(row(id)).toMatchObject({ status: 'CHANGES_REQUESTED', deliveryDueAt: at(12 * DAY), pendingExtensionId: null });
    await expect(ask(id, 1, at(12 * DAY))).rejects.toMatchObject({ statusCode: 409, code: 'DELIVERY_OVERDUE' });
  });

  it('overdue: the client gives more time or gets everything back; the creator gets nothing', async () => {
    const id = await changeAsked();
    await expect(S.refundUndelivered(id, { clientId: CLIENT, now: at(8 * DAY) })).rejects.toMatchObject({ statusCode: 409, code: 'NOT_OVERDUE' });
    await expect(X.giveMoreTime(CLIENT, id, { newDueAt: at(10 * DAY).toISOString() }, at(8 * DAY))).rejects.toMatchObject({ statusCode: 409, code: 'NOT_OVERDUE' });
    expect((await S.getBooking(CLIENT, id)).overdue).toBe(false);
    await X.giveMoreTime(CLIENT, id, { newDueAt: at(12 * DAY).toISOString() }, at(10 * DAY));
    expect(row(id).deliveryDueAt).toEqual(at(12 * DAY));
    await expect(S.refundUndelivered(id, { clientId: CREATOR, now: at(13 * DAY) })).rejects.toMatchObject({ statusCode: 403 });

    const out = await S.refundUndelivered(id, { clientId: CLIENT, now: at(13 * DAY) });
    expect(out).toEqual({ status: 'REFUNDED', toCardCents: 6000, toCreditCents: 0, alreadyRefunded: false });
    expect((await S.refundUndelivered(id, { clientId: CLIENT, now: at(14 * DAY) })).alreadyRefunded).toBe(true);
    expect(refunds()).toHaveLength(1);
    expect(kinds(id, 'TRANSFER')).toHaveLength(0);
    expect(kinds(id, 'RELEASE')).toHaveLength(0);
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
    expect(h.db.bookingEvent.rows.find((e: any) => e.bookingId === id && e.to === 'REFUNDED')).toMatchObject({ from: 'CHANGES_REQUESTED', meta: { noDelivery: true } });
    // The files stay locked for the client.
    const b = await S.getBooking(CLIENT, id);
    expect(b.downloadsUnlocked).toBe(false);
    expect(b.deliveries[0].fileUrl).toBeNull();
    await expect(S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(3) }] })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('the job refunds 7 days after the new due date, and a new version in time stops it', async () => {
    const id = await changeAsked();
    expect(await runDeliveryReminders(at(8 * DAY + 1))).toBe(1);
    expect(await runDeliveryReminders(at(9 * DAY + 1))).toBe(1);
    expect(sent(CLIENT, 'booking.delivery_overdue')).toHaveLength(1);
    expect(await runNoDeliveryRefunds(at(16 * DAY - 1))).toBe(0);
    expect(await runNoDeliveryRefunds(at(16 * DAY))).toBe(1);
    expect(row(id).status).toBe('REFUNDED');

    const other = await changeAsked();
    await S.deliver(CREATOR, other, { files: [{ fileUrl: deliveryUrl(3) }] }, at(10 * DAY)); // late, still allowed
    expect(await runNoDeliveryRefunds(at(40 * DAY))).toBe(0);
    await expect(S.refundUndelivered(other, { clientId: CLIENT, now: at(11 * DAY) })).rejects.toMatchObject({ statusCode: 409 });
    expect(row(other).status).toBe('DELIVERED');
  });
});

describe('report a problem', () => {
  it('closes a request for more time that was not answered', async () => {
    const id = await started();
    await ask(id, 3);
    await S.openDispute(CLIENT, id, 'The creator stopped answering', { asClientId: CLIENT, now: at(2 * DAY) });
    expect(row(id)).toMatchObject({ status: 'DISPUTED', pendingExtensionId: null });
    expect(exts()[0]).toMatchObject({ status: 'CLOSED', answeredAt: at(2 * DAY) });
    await expect(X.answerExtension(CLIENT, id, exts()[0].id, true, at(3 * DAY))).rejects.toMatchObject({ statusCode: 409, code: 'EXTENSION_CLOSED' });
    expect(row(id).deliveryDueAt).toEqual(DUE);
    // A disputed booking is never refunded for no delivery, by the client or the job.
    await expect(S.refundUndelivered(id, { clientId: CLIENT, now: at(30 * DAY) })).rejects.toMatchObject({ statusCode: 409 });
    expect(await runNoDeliveryRefunds(at(30 * DAY))).toBe(0);
    expect((await S.getBooking(CLIENT, id)).pendingExtension).toBeNull();
  });

  it('answered requests stay as they were', async () => {
    const id = await started();
    await ask(id, 3);
    await X.answerExtension(CLIENT, id, exts()[0].id, false, at(DAY));
    await S.openDispute(CLIENT, id, 'Not what we agreed', { asClientId: CLIENT });
    expect(exts()[0].status).toBe('DECLINED');
  });
});

describe('why a booking was refunded', () => {
  it('both sides get the reason, the due date and the amount; other bookings get null', async () => {
    const id = await started();
    expect((await S.getBooking(CLIENT, id)).noDeliveryRefund).toBeNull();
    await S.refundUndelivered(id, { clientId: CLIENT, now: at(8 * DAY) });
    for (const user of [CLIENT, CREATOR]) {
      expect((await S.getBooking(user, id)).noDeliveryRefund).toMatchObject({ deliveryDueAt: DUE.toISOString(), auto: false, toCardCents: 6000, toCreditCents: 0, refundCents: 6000 });
    }
  });

  it('a refund decided by an admin after a report is not a no-delivery refund', async () => {
    const id = await started();
    await S.openDispute(CLIENT, id, 'The creator never came back', { asClientId: CLIENT });
    await S.refundBooking(id, { actorId: 'admin' });
    expect(row(id).status).toBe('REFUNDED');
    expect((await S.getBooking(CLIENT, id)).noDeliveryRefund).toBeNull();
  });
});

describe('admin booking detail', () => {
  it('shows the due date, the requests and the automatic refund date', async () => {
    const id = await started();
    await ask(id, 3);
    vi.spyOn(h.db.booking, 'findUnique').mockResolvedValueOnce({ ...row(id), events: [], messages: [], ledger: ledger(id), reviews: [], reports: [], deliveries: [] });
    const d = await AdminService.bookingDetail(id);
    expect(d.deliveryDueAt).toEqual(DUE);
    expect(d.autoRefundAt).toEqual(at(14 * DAY));
    expect(d).toMatchObject({ overdue: false, extensionsLeft: 1 });
    expect(d.extensions).toMatchObject([{ by: 'CREATOR', status: 'PENDING', reason: 'The edit takes longer' }]);
  });
});
