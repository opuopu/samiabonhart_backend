import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { notify } from '../../src/lib/notify';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import * as S from '../../src/modules/Booking/booking.service';
import * as R from '../../src/modules/Booking/booking.reschedule';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';

beforeEach(() => {
  h.db = makeDb();
  setPaymentProvider(makeProvider());
  clearBusinessRuleCache();
  vi.mocked(notify).mockClear();
});

async function accepted() {
  await seed(h.db);
  const res = await S.requestBooking(CLIENT, {
    offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true,
  } as any);
  await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
  await S.accept(CREATOR, res.booking.id);
  vi.mocked(notify).mockClear();
  return res.booking.id as string;
}
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const requests = () => h.db.rescheduleRequest.rows;
const reschedEvents = (id: string) =>
  h.db.bookingEvent.rows.filter((e: any) => e.bookingId === id && e.meta?.reschedule).map((e: any) => e.meta.reschedule.action);
const systemRows = (id: string) => h.db.message.rows.filter((m: any) => m.bookingId === id && m.system).map((m: any) => m.body);
const pushedTo = () => vi.mocked(notify).mock.calls.map((c) => [c[0], c[1]]);

describe('reschedule (BOOK-10)', () => {
  it('client proposes, creator accepts: start moves, event + system row + push to the client', async () => {
    const id = await accepted();
    const next = inHours(96);
    await R.propose(CLIENT, id, next);
    expect(pushedTo()).toEqual([[CREATOR, 'booking.reschedule_requested']]);
    expect(await R.getPending(CREATOR, id)).toMatchObject({ mine: false });
    expect(await R.getPending(CLIENT, id)).toMatchObject({ mine: true });

    vi.mocked(notify).mockClear();
    const out = await R.respond(CREATOR, id, 'accept');
    expect(out.status).toBe('ACCEPTED');
    expect(row(id).startsAt.getTime()).toBe(next.getTime());
    expect(row(id).status).toBe('ACCEPTED');
    expect(requests()[0]).toMatchObject({ status: 'ACCEPTED' });
    expect(requests()[0].respondedAt).toBeInstanceOf(Date);
    expect(reschedEvents(id)).toEqual(['proposed', 'accepted']);
    expect(systemRows(id)).toHaveLength(2);
    expect(pushedTo()).toEqual([[CLIENT, 'booking.reschedule_accepted']]);
    expect(await R.getPending(CLIENT, id)).toBeNull();
  });

  it('creator proposes, client declines: start stays', async () => {
    const id = await accepted();
    const before = row(id).startsAt.getTime();
    await R.propose(CREATOR, id, inHours(100));
    await R.respond(CLIENT, id, 'decline');
    expect(row(id).startsAt.getTime()).toBe(before);
    expect(requests()[0].status).toBe('DECLINED');
    expect(reschedEvents(id)).toEqual(['proposed', 'declined']);
    expect(pushedTo()).toContainEqual([CREATOR, 'booking.reschedule_declined']);
  });

  it('only one pending request at a time', async () => {
    const id = await accepted();
    await R.propose(CLIENT, id, inHours(96));
    await expect(R.propose(CREATOR, id, inHours(97))).rejects.toMatchObject({ statusCode: 409 });
    await R.withdraw(CLIENT, id);
    expect(requests()[0].status).toBe('CANCELLED');
    await R.propose(CREATOR, id, inHours(97));
    expect(requests().filter((r: any) => r.status === 'PENDING')).toHaveLength(1);
    expect(reschedEvents(id)).toEqual(['proposed', 'withdrawn', 'proposed']);
  });

  it('the requester cannot answer their own request; strangers are refused', async () => {
    const id = await accepted();
    await R.propose(CLIENT, id, inHours(96));
    await expect(R.respond(CLIENT, id, 'accept')).rejects.toMatchObject({ statusCode: 403 });
    await expect(R.propose('stranger', id, inHours(90))).rejects.toMatchObject({ statusCode: 403 });
    await expect(R.withdraw(CREATOR, id)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('only while ACCEPTED, and only to a future time', async () => {
    const id = await accepted();
    await expect(R.propose(CLIENT, id, inHours(-1))).rejects.toMatchObject({ statusCode: 400 });
    await R.propose(CLIENT, id, inHours(96));
    await S.onTheWay(CREATOR, id);
    await expect(R.respond(CREATOR, id, 'accept')).rejects.toMatchObject({ statusCode: 409 });
    await expect(R.propose(CREATOR, id, inHours(98))).rejects.toMatchObject({ statusCode: 409 });
    expect(await R.getPending(CLIENT, id)).toBeNull();
  });

  it('a requested booking cannot be rescheduled', async () => {
    await seed(h.db);
    const res = await S.requestBooking(CLIENT, {
      offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'CREATOR_SPOT', agree: true,
    } as any);
    await expect(R.propose(CLIENT, res.booking.id, inHours(80))).rejects.toMatchObject({ statusCode: 409 });
  });
});
