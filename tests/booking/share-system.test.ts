import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { notify } from '../../src/lib/notify';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import * as S from '../../src/modules/Booking/booking.service';
import { createShare, getShared, revokeShare } from '../../src/modules/Booking/booking.share';
import { SYSTEM_TEXT } from '../../src/modules/Booking/booking.system';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';

beforeEach(() => {
  h.db = makeDb();
  setPaymentProvider(makeProvider());
  clearBusinessRuleCache();
  vi.mocked(notify).mockClear();
});

async function booked(accept = true) {
  await seed(h.db);
  h.db.creatorProfile.rows[0].displayName = 'Maya Lopez';
  h.db.creatorProfile.rows[0].city = 'Lisbon';
  const res = await S.requestBooking(CLIENT, {
    offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: '12 Rua Augusta, flat 3', agree: true,
  } as any);
  await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
  if (accept) await S.accept(CREATOR, res.booking.id);
  return res.booking.id as string;
}
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const systemRows = (id: string) => h.db.message.rows.filter((m: any) => m.bookingId === id && m.system).map((m: any) => m.body);

describe('share link (BOOK-12)', () => {
  it('creates once, public view has safe fields only, revoke kills the link', async () => {
    const id = await booked();
    const a = await createShare(CLIENT, id);
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(a.url).toMatch(new RegExp(`/b/${a.token}$`));
    expect((await createShare(CLIENT, id)).token).toBe(a.token);

    const pub = await getShared(a.token);
    expect(Object.keys(pub).sort()).toEqual(['city', 'creator', 'startsAt', 'status']);
    expect(Object.keys(pub.creator).sort()).toEqual(['firstName', 'photoUrl']);
    expect(pub).toMatchObject({ city: 'Lisbon', status: 'ACCEPTED', creator: { firstName: 'Maya' } });
    const text = JSON.stringify(pub);
    for (const secret of ['Rua Augusta', '6000', row(id).sessionCode, 'k@x.io', 'Lopez']) expect(text).not.toContain(secret);

    await revokeShare(CLIENT, id);
    await expect(getShared(a.token)).rejects.toMatchObject({ statusCode: 404 });
    expect((await createShare(CLIENT, id)).token).not.toBe(a.token);
  });

  it('only the two parties; the creator only after accept; not for finished bookings', async () => {
    const id = await booked(false);
    await expect(createShare('stranger', id)).rejects.toMatchObject({ statusCode: 403 });
    await expect(createShare(CREATOR, id)).rejects.toMatchObject({ statusCode: 403 });
    await expect(revokeShare('stranger', id)).rejects.toMatchObject({ statusCode: 403 });
    await S.accept(CREATOR, id);
    expect((await createShare(CREATOR, id)).token).toBeTruthy();
    await S.cancelByCreator(CREATOR, id);
    await revokeShare(CLIENT, id);
    await expect(createShare(CLIENT, id)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('bad or unknown tokens are 404', async () => {
    await expect(getShared('short')).rejects.toMatchObject({ statusCode: 404 });
    await expect(getShared('x'.repeat(32))).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('system messages (CHAT-03)', () => {
  it('on the way, check-in, started, delivered', async () => {
    const id = await booked();
    await S.onTheWay(CREATOR, id);
    await S.checkIn(CREATOR, id, row(id).sessionCode);
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl() }] });
    expect(systemRows(id)).toEqual([SYSTEM_TEXT.onTheWay, SYSTEM_TEXT.checkedIn, SYSTEM_TEXT.started, SYSTEM_TEXT.delivered]);
    expect(h.db.message.rows.every((m: any) => m.senderId === undefined)).toBe(true);
  });

  it('cancel posts who cancelled, then the chat-closed row', async () => {
    const id = await booked();
    await S.cancelByClient(CLIENT, id);
    expect(systemRows(id)).toEqual([SYSTEM_TEXT.cancelledByClient, SYSTEM_TEXT.chatLocked]);
    const id2 = await (async () => {
      h.db = makeDb();
      return booked();
    })();
    await S.cancelByCreator(CREATOR, id2);
    expect(systemRows(id2)).toEqual([SYSTEM_TEXT.cancelledByCreator, SYSTEM_TEXT.chatLocked]);
  });

  it('a failing chat write never fails the booking action', async () => {
    const id = await booked();
    h.db.message.create = async () => {
      throw new Error('db down');
    };
    await S.onTheWay(CREATOR, id);
    expect(row(id).status).toBe('ON_THE_WAY');
  });
});

describe('check-in lock (BOOK-06)', () => {
  it('3 wrong codes lock it, post a support row and tell both sides', async () => {
    const id = await booked();
    const wrong = row(id).sessionCode === '0000' ? '1111' : '0000';
    await expect(S.checkIn(CREATOR, id, wrong)).rejects.toMatchObject({ statusCode: 400 });
    await expect(S.checkIn(CREATOR, id, wrong)).rejects.toMatchObject({ statusCode: 400 });
    await expect(S.checkIn(CREATOR, id, wrong)).rejects.toMatchObject({ statusCode: 423, message: expect.stringContaining('Contact support') });
    await expect(S.checkIn(CREATOR, id, row(id).sessionCode)).rejects.toMatchObject({ statusCode: 423 });
    expect(row(id).status).toBe('ACCEPTED');
    expect(systemRows(id)).toEqual([SYSTEM_TEXT.checkInLocked(3)]);
    const locked = vi.mocked(notify).mock.calls.filter((c) => c[1] === 'safety.checkin_locked').map((c) => c[0]);
    expect(locked.sort()).toEqual([CLIENT, CREATOR].sort());
  });
});
