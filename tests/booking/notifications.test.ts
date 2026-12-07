import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { runAutoRelease, runAutoReleaseReminders, runExpiry, runPayouts } from '../../src/jobs/bookingJobs';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { notify } from '../../src/lib/notify';
import * as S from '../../src/modules/Booking/booking.service';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
/** [userId, type] pairs sent so far. */
const sent = () => vi.mocked(notify).mock.calls.map((c) => [c[0], c[1]] as [string, string]);
const sentTo = (user: string, type: string) => sent().filter(([u, t]) => u === user && t === type).length;

beforeEach(async () => {
  h.db = makeDb();
  setPaymentProvider(makeProvider());
  clearBusinessRuleCache();
  vi.mocked(notify).mockClear();
  await seed(h.db);
});

const book = async () => {
  const res = await S.requestBooking('client-1', { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'VIDEO_CALL', agree: true } as any);
  await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
  return res.booking.id;
};

describe('booking notifications (NOTIF-01)', () => {
  it('tells the right person at every step of a happy path', async () => {
    const id = await book();
    expect(sentTo('creator-user-1', 'booking.requested')).toBe(1);
    await S.accept('creator-user-1', id);
    expect(sentTo('client-1', 'booking.accepted')).toBe(1);
    await S.onTheWay('creator-user-1', id);
    expect(sentTo('client-1', 'booking.on_the_way')).toBe(1);
    await S.checkIn('creator-user-1', id, row(id).sessionCode);
    expect(sentTo('client-1', 'booking.started')).toBe(1);
    await S.deliver('creator-user-1', id, { files: [{ fileUrl: 'https://cdn.test/a.jpg' }] });
    expect(sentTo('client-1', 'booking.delivered')).toBe(1);
    await S.approve('client-1', id);
    expect(sentTo('client-1', 'payment.released')).toBe(1);
    expect(sentTo('creator-user-1', 'payment.released')).toBe(1);
  });

  it('tells the client when declined and both sides when a request expires', async () => {
    const a = await book();
    await S.decline('creator-user-1', a);
    expect(sentTo('client-1', 'booking.declined')).toBe(1);
    const b = await book();
    expect(await runExpiry(inHours(25))).toBe(1);
    expect(row(b).status).toBe('EXPIRED');
    expect(sentTo('client-1', 'booking.expired')).toBe(1);
    expect(sentTo('creator-user-1', 'booking.expired')).toBe(1);
  });

  it('tells the other side about cancellations and disputes', async () => {
    const a = await book();
    await S.accept('creator-user-1', a);
    await S.cancelByClient('client-1', a);
    expect(sentTo('creator-user-1', 'booking.cancelled')).toBe(1);

    const b = await book();
    await S.accept('creator-user-1', b);
    await S.cancelByCreator('creator-user-1', b);
    expect(sentTo('client-1', 'booking.cancelled')).toBe(1);

    const c = await book();
    await S.accept('creator-user-1', c);
    await S.checkIn('creator-user-1', c, row(c).sessionCode);
    await S.openDispute('client-1', c, 'Wrong files', { asClientId: 'client-1' });
    expect(sentTo('creator-user-1', 'payment.dispute_opened')).toBe(1);
    await S.refundBooking(c, { actorId: 'admin-1' });
    expect(sentTo('client-1', 'payment.dispute_resolved')).toBe(1);
    expect(sentTo('creator-user-1', 'payment.dispute_resolved')).toBe(1);
  });

  it('does not tell the creator about a card hold that never went through', async () => {
    const res = await S.requestBooking('client-1', { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'VIDEO_CALL', agree: true } as any);
    await S.cancelUnpaidBooking(`pi_${res.booking.id}`, 'card_declined');
    expect(sent()).toEqual([]);
  });

  it('sends a payout message once when the transfer goes out', async () => {
    const id = await book();
    await S.accept('creator-user-1', id);
    await S.checkIn('creator-user-1', id, row(id).sessionCode);
    await S.deliver('creator-user-1', id, { files: [{ fileUrl: 'https://cdn.test/a.jpg' }] });
    await S.approve('client-1', id);
    expect(await runPayouts(inHours(30))).toBe(1);
    expect(await runPayouts(inHours(30))).toBe(0);
    expect(sentTo('creator-user-1', 'payout.sent')).toBe(1);
  });
});

describe('auto-release reminder (SYS-05)', () => {
  async function delivered() {
    const id = await book();
    await S.accept('creator-user-1', id);
    await S.checkIn('creator-user-1', id, row(id).sessionCode);
    await S.deliver('creator-user-1', id, { files: [{ fileUrl: 'https://cdn.test/a.jpg' }] });
    return id;
  }

  it('reminds the client once, 24h before the 48h auto-release', async () => {
    const id = await delivered();
    expect(await runAutoReleaseReminders(inHours(23))).toBe(0); // too early
    expect(await runAutoReleaseReminders(inHours(25))).toBe(1);
    expect(await runAutoReleaseReminders(inHours(26))).toBe(0); // already reminded
    expect(sentTo('client-1', 'payment.auto_release_reminder')).toBe(1);
    expect(vi.mocked(notify).mock.calls.find((c) => c[1] === 'payment.auto_release_reminder')?.[2]).toMatchObject({ bookingId: id });
  });

  it('skips bookings already released or past the auto-release time', async () => {
    const id = await delivered();
    expect(await runAutoRelease(inHours(49))).toBe(1);
    expect(await runAutoReleaseReminders(inHours(49))).toBe(0);
    expect(row(id).status).toBe('RELEASED');
    expect(sentTo('client-1', 'payment.auto_release_reminder')).toBe(0);
  });

  it('retries after a failed send instead of losing the reminder', async () => {
    await delivered();
    vi.mocked(notify).mockRejectedValueOnce(new Error('down'));
    expect(await runAutoReleaseReminders(inHours(25))).toBe(0);
    expect(await runAutoReleaseReminders(inHours(25))).toBe(1);
  });
});
