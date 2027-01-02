import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { BUSINESS_RULE_DEFAULTS } from '../../src/lib/businessRuleKeys';
import { momentText } from '../../src/lib/dateText';
import { notify } from '../../src/lib/notify';
import * as R from '../../src/modules/Booking/booking.reschedule';
import * as S from '../../src/modules/Booking/booking.service';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);

beforeEach(async () => {
  h.db = makeDb();
  h.db.violation = { create: vi.fn().mockResolvedValue({}), count: vi.fn().mockResolvedValue(0) };
  setPaymentProvider(makeProvider());
  clearBusinessRuleCache();
  vi.mocked(notify).mockClear();
  await seed(h.db, { arrivalLimits: true });
});

const request = (over: Record<string, unknown> = {}) =>
  S.requestBooking(CLIENT, { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: '12 Ocean Drive', agree: true, ...over } as any);
async function accepted(over: Record<string, unknown> = {}) {
  const res = await request(over);
  await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
  await S.accept(CREATOR, res.booking.id, new Date(), over.kind === 'NOW' ? { arrivalMinutes: 180 } : undefined);
  return res.booking.id as string;
}
const beforeStart = (id: string, minutes: number) => new Date(row(id).startsAt.getTime() - minutes * 60_000);

describe('on my way and check-in open shortly before the start', () => {
  it('on my way: from 3 hours before, with the opening time in the answer', async () => {
    const id = await accepted();
    const opensAt = beforeStart(id, 180);
    await expect(S.onTheWay(CREATOR, id)).rejects.toMatchObject({ statusCode: 409, code: 'ON_THE_WAY_TOO_EARLY', data: { opensAt: opensAt.toISOString() }, message: expect.stringContaining(momentText(opensAt)) });
    await expect(S.onTheWay(CREATOR, id, beforeStart(id, 181))).rejects.toMatchObject({ code: 'ON_THE_WAY_TOO_EARLY' });
    expect(row(id).status).toBe('ACCEPTED');
    await S.onTheWay(CREATOR, id, opensAt);
    expect(row(id).status).toBe('ON_THE_WAY');
  });

  it('check-in: from 1 hour before; an early try is not counted and cancelling stays possible', async () => {
    const id = await accepted();
    const code = row(id).sessionCode;
    await expect(S.checkIn(CREATOR, id, code, beforeStart(id, 61))).rejects.toMatchObject({ statusCode: 409, code: 'CHECK_IN_TOO_EARLY', data: { opensAt: beforeStart(id, 60).toISOString() } });
    await expect(S.checkIn(CREATOR, id, code === '0000' ? '1111' : '0000', beforeStart(id, 61))).rejects.toMatchObject({ code: 'CHECK_IN_TOO_EARLY' });
    expect(row(id)).toMatchObject({ status: 'ACCEPTED', codeAttempts: 0 });
    await S.checkIn(CREATOR, id, code, beforeStart(id, 60));
    expect(row(id).status).toBe('STARTED');
  });

  it('a Now booking has no limit', async () => {
    await h.db.creatorProfile.update({ where: { id: 'creator-1' }, data: { online: true, availableUntil: inHours(4) } });
    const id = await accepted({ kind: 'NOW', startsAt: undefined });
    await S.onTheWay(CREATOR, id);
    await S.checkIn(CREATOR, id, row(id).sessionCode);
    expect(row(id).status).toBe('STARTED');
  });

  it('the creator sees the opening times, and the numbers are project rules', async () => {
    const id = await accepted();
    expect(await S.getBooking(CREATOR, id)).toMatchObject({ onTheWayOpensAt: beforeStart(id, 180), checkInOpensAt: beforeStart(id, 60) });
    expect(BUSINESS_RULE_DEFAULTS.ON_THE_WAY_OPEN_BEFORE_MIN.value).toBe(180);
    expect(BUSINESS_RULE_DEFAULTS.CHECKIN_OPEN_BEFORE_MIN.value).toBe(60);
  });
});

describe('the place', () => {
  it('is required at the client and optional elsewhere', async () => {
    for (const placeText of [undefined, '', '   ']) {
      await expect(request({ placeText })).rejects.toMatchObject({ statusCode: 400, code: 'PLACE_REQUIRED' });
    }
    expect(h.db.booking.rows).toHaveLength(0);
    expect((await request({ whereKind: 'CREATOR_SPOT', placeText: ' ' })).booking).toMatchObject({ placeText: null });
  });

  it('the creator gets the address only after accepting, and is told when none was given', async () => {
    const res = await request();
    await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
    expect(await S.getBooking(CREATOR, res.booking.id)).toMatchObject({ placeText: null, placeSet: true });
    await S.accept(CREATOR, res.booking.id);
    expect(await S.getBooking(CREATOR, res.booking.id)).toMatchObject({ placeText: '12 Ocean Drive', placeSet: true });
    row(res.booking.id).placeText = null; // an older booking
    expect(await S.getBooking(CREATOR, res.booking.id)).toMatchObject({ placeText: null, placeSet: false });
  });

  it('a blocked contact names the field', async () => {
    await expect(request({ brief: 'mail ana@mail.com' })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('in the note.') });
    await expect(request({ placeText: 'ask ana@mail.com' })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('in the address.') });
  });
});

describe('a second active booking', () => {
  it('names the booking that is in the way', async () => {
    const id = await accepted();
    await expect(request()).rejects.toMatchObject({ statusCode: 409, code: 'ACTIVE_BOOKING', data: { bookingId: id } });
  });
});

describe('deliveries', () => {
  async function delivered() {
    const id = await accepted();
    await S.checkIn(CREATOR, id, row(id).sessionCode, beforeStart(id, 0));
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1) }, { fileUrl: deliveryUrl(2).replace('.jpg', '.mp4') }] });
    await S.requestChange(CLIENT, id, { reason: 'EDIT', details: 'Warmer colours please' } as any);
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(3) }] });
    return id;
  }

  it('keeps every version, and no full address reaches the client before the release', async () => {
    const id = await delivered();
    const before = await S.getBooking(CLIENT, id);
    expect(before.deliveries.map((d: any) => [d.round, d.kind, d.fileType, d.fileUrl, d.previewUrl])).toEqual([
      [1, 'photo', 'JPG', null, null], [1, 'video', 'MP4', null, null], [2, 'photo', 'JPG', null, null],
    ]);
    expect(JSON.stringify(before)).not.toContain('/delivery/');

    await S.approve(CLIENT, id);
    const after = await S.getBooking(CLIENT, id);
    expect(after.deliveries.map((d: any) => d.round)).toEqual([1, 1, 2]);
    expect(after.deliveries.every((d: any) => d.fileUrl)).toBe(true);
  });

  it('shows the review and only the tip that can still be paid', async () => {
    const id = await delivered();
    await S.approve(CLIENT, id);
    expect((await S.getBooking(CLIENT, id)).myReview).toBeNull();
    const review = await h.db.review.create({ data: { bookingId: id, authorId: CLIENT, subjectId: CREATOR, rating: 5, chips: [], text: 'Lovely', tipCents: 500 } });
    expect((await S.getBooking(CLIENT, id)).myReview).toMatchObject({ rating: 5, text: 'Lovely', tipCents: 500, tipPaid: false, tipOpen: true });
    await h.db.ledgerEntry.create({ data: { bookingId: id, kind: 'TIP', amountCents: 500, idempotencyKey: `${id}:tip:charge` } });
    expect((await S.getBooking(CLIENT, id)).myReview).toMatchObject({ tipPaid: true, tipOpen: false });
    review.tipCents = 0;
    expect((await S.getBooking(CLIENT, id)).myReview).toMatchObject({ tipPaid: false, tipOpen: false });
    expect(await S.getBooking(CREATOR, id)).toMatchObject({ myReview: null });
  });
});

describe('what came back after closing', () => {
  it('open: nothing; before accept: the hold; after accept: what the cancellation gave', async () => {
    const res = await request();
    const first = res.booking.id as string;
    await S.confirmCardHold(`pi_${first}`, res.cardCents);
    expect((await S.getBooking(CLIENT, first)).moneyBack).toBeNull();
    await S.cancelByClient(CLIENT, first);
    expect((await S.getBooking(CLIENT, first)).moneyBack).toEqual({ toCardCents: 0, toCreditCents: 0, holdReleasedCents: 6000 });

    const second = await accepted({ startsAt: inHours(24).toISOString() });
    await S.cancelByClient(CLIENT, second);
    expect((await S.getBooking(CLIENT, second)).moneyBack).toMatchObject({ toCardCents: 3000, holdReleasedCents: 0 });
  });
});

describe('times in notices', () => {
  it('are readable, and go along as data', async () => {
    const id = await accepted();
    vi.mocked(notify).mockClear();
    const next = new Date('2027-01-29T09:30:00Z');
    await R.propose(CLIENT, id, next, new Date('2027-01-01T00:00:00Z'));
    const [, type, payload, text] = vi.mocked(notify).mock.calls[0] as any[];
    expect(type).toBe('booking.reschedule_requested');
    expect(payload.when).toEqual({ at: next.toISOString(), text: 'Fri, Jan 29, 2027, 9:30 AM UTC' });
    expect(text.body).toContain(payload.when.text);
    expect(h.db.message.rows.at(-1).body).toBe('New time proposed: Fri, Jan 29, 2027, 9:30 AM UTC.');
  });
});
