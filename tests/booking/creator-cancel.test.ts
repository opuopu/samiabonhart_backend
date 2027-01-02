import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any, violation: vi.fn() }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../../src/modules/Strike/violation.service', () => ({ recordViolation: h.violation }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { notify } from '../../src/lib/notify';
import { cancelReasonText } from '../../src/modules/Booking/booking.cancelReason';
import * as S from '../../src/modules/Booking/booking.service';
import { BookingValidation } from '../../src/modules/Booking/booking.validation';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';
let provider: ReturnType<typeof makeProvider>;
let id: string;
const row = () => h.db.booking.rows.find((b: any) => b.id === id);
/** As the route does it: the body through the schema, then the service. */
const cancel = async (body?: unknown, user = CREATOR) => S.cancelByCreator(user, id, (await BookingValidation.creatorCancel.parseAsync({ body })).body);
const notices = () => vi.mocked(notify).mock.calls.filter((c) => c[1] === 'booking.cancelled');

beforeEach(async () => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  vi.clearAllMocks();
  await seed(h.db);
  h.db.creatorProfile.rows[0].displayName = 'Mira';
  const res = await S.requestBooking(CLIENT, { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'CREATOR_SPOT', agree: true } as any);
  id = res.booking.id;
  await S.confirmCardHold(`pi_${id}`, res.cardCents);
  await S.accept(CREATOR, id);
});

describe('a creator cancels with a reason', () => {
  it.each([
    ['I’m sick or have an emergency', 'SICK', 'Mira is sick or has an emergency and had to cancel.'],
    ["I'm sick or have an emergency", 'SICK', 'Mira is sick or has an emergency and had to cancel.'],
    ['Double booked', 'DOUBLE_BOOKED', 'Mira was double booked and had to cancel.'],
    ['Client asked me to cancel', 'CLIENT_ASKED', 'Mira cancelled and says you asked for it.'],
    ['Safety concern', 'SAFETY', 'Mira had to cancel.'],
    ['Something else', 'OTHER', 'Mira had to cancel.'],
    ['My camera broke', 'OTHER', 'Mira had to cancel.'],
    [42, 'OTHER', 'Mira had to cancel.'],
  ])('%s is saved as %s', async (reason, key, text) => {
    await cancel({ reason });
    expect(row()).toMatchObject({ status: 'CANCELLED_BY_CREATOR', cancelReason: key, cancelNote: null });
    expect(notices()).toHaveLength(1);
    expect(notices()[0][0]).toBe(CLIENT);
    expect(notices()[0][3].body).toBe(`${text} Your refund is on its way.`);
  });

  it.each([[undefined], [{}], [{ reason: null, note: null }], [{ reason: '', note: '  ' }]])('older apps send %j and can still cancel', async (body) => {
    await cancel(body);
    expect(row()).toMatchObject({ status: 'CANCELLED_BY_CREATOR', cancelReason: null, cancelNote: null });
    expect(provider.calls.filter((c) => c.name === 'refund')).toHaveLength(1);
  });

  it('a safety reason and the note reach neither the client nor the chat', async () => {
    await cancel({ reason: 'Safety concern', note: 'They scared me' });
    expect(row()).toMatchObject({ cancelReason: 'SAFETY', cancelNote: 'They scared me' });
    const seen = JSON.stringify([
      await S.getBooking(CLIENT, id), await S.listBookings(CLIENT, 'client'), await S.getBooking(CREATOR, id),
      vi.mocked(notify).mock.calls, h.db.message.rows, h.db.bookingEvent.rows,
    ]);
    expect(seen).not.toMatch(/safety|scared|cancelReason|cancelNote/i);
  });

  it('the admin reads the sentence, not the key', () => {
    expect(cancelReasonText('SAFETY')).toBe('Safety concern');
    expect(cancelReasonText(null)).toBeNull();
  });

  it('contact details in the note: refused, counted, nothing cancelled and no money moved', async () => {
    await expect(cancel({ reason: 'Double booked', note: 'text me on 555 123 4567' })).rejects.toMatchObject({ statusCode: 400 });
    expect(h.violation).toHaveBeenCalledWith(CREATOR, 'NOTE', expect.arrayContaining(['phone']));
    expect(row()).toMatchObject({ status: 'ACCEPTED' });
    expect(provider.calls.filter((c) => c.name === 'refund')).toHaveLength(0);
  });

  it('a note has at most 300 characters', async () => {
    await expect(cancel({ note: 'a'.repeat(301) })).rejects.toThrow();
  });

  it('only the creator of the booking, and only once', async () => {
    await expect(cancel({ reason: 'Double booked' }, CLIENT)).rejects.toMatchObject({ statusCode: 403 });
    await cancel({ reason: 'Double booked' });
    await expect(cancel({ reason: 'Safety concern', note: 'x' })).rejects.toBeTruthy();
    expect(row().cancelReason).toBe('DOUBLE_BOOKED');
    expect(provider.calls.filter((c) => c.name === 'refund')).toHaveLength(1);
  });
});

describe('myReview in the booking', () => {
  it('each side sees its own review, never the one of the other side', async () => {
    expect(await S.getBooking(CREATOR, id)).toMatchObject({ myReview: null });
    await h.db.review.create({ data: { bookingId: id, authorId: CREATOR, subjectId: CLIENT, rating: 4, chips: ['On time'], text: 'Kind' } });
    expect((await S.getBooking(CREATOR, id) as any).myReview).toEqual({ rating: 4, chips: ['On time'], text: 'Kind', reply: null });
    expect((await S.getBooking(CLIENT, id) as any).myReview).toBeNull();
    await h.db.review.create({ data: { bookingId: id, authorId: CLIENT, subjectId: CREATOR, rating: 5, chips: [], text: 'Great' } });
    expect((await S.getBooking(CLIENT, id) as any).myReview).toMatchObject({ rating: 5, text: 'Great' });
    expect((await S.getBooking(CREATOR, id) as any).myReview.rating).toBe(4);
  });
});
