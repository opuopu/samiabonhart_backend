import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../../src/modules/Moderation/moderation.service', () => ({ moderateUploads: vi.fn() }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import * as S from '../../src/modules/Booking/booking.service';
import { BookingValidation } from '../../src/modules/Booking/booking.validation';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';

beforeEach(() => {
  h.db = makeDb();
  setPaymentProvider(makeProvider());
  clearBusinessRuleCache();
});

/** A booking in STARTED, ready to deliver. */
async function started(mode = 'FORME') {
  await seed(h.db, { mode });
  const { booking, cardCents } = await S.requestBooking(CLIENT, {
    offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true,
  } as any);
  await S.confirmCardHold(`pi_${booking.id}`, cardCents);
  await S.accept(CREATOR, booking.id);
  await S.onTheWay(CREATOR, booking.id);
  await S.checkIn(CREATOR, booking.id, h.db.booking.rows[0].sessionCode);
  return booking.id as string;
}

async function expectRejected(id: string, files: { fileUrl: string; previewUrl?: string }[]) {
  await expect(S.deliver(CREATOR, id, { files })).rejects.toMatchObject({ statusCode: 400 });
  expect(h.db.booking.rows[0].status).toBe('STARTED');
  expect(h.db.delivery.rows).toHaveLength(0);
}

describe('delivery files', () => {
  it.each([
    ['another site', 'https://evil.test/a.jpg'],
    ['a look-alike host', deliveryUrl().replace('cdn.test', 'cdn.test.evil.test')],
    ['another user', deliveryUrl(1, 'creator-user-2')],
    ['the portfolio folder', deliveryUrl().replace('/delivery/', '/portfolio/')],
    ['a path that climbs out', deliveryUrl().replace('/delivery/', '/delivery/../portfolio/')],
    ['an encoded path', deliveryUrl().replace('/delivery/', '/delivery/%2e%2e/portfolio/')],
    ['a query string', `${deliveryUrl()}?x=1`],
  ])('rejects %s, as file and as preview', async (_name, url) => {
    const id = await started();
    await expectRejected(id, [{ fileUrl: url }]);
    await expectRejected(id, [{ fileUrl: deliveryUrl(9), previewUrl: url }]);
  });

  it('rejects over 20 files and takes exactly 20', async () => {
    const id = await started();
    const files = Array.from({ length: 21 }, (_, i) => ({ fileUrl: deliveryUrl(i + 1) }));
    await expectRejected(id, files);
    expect(BookingValidation.deliver.safeParse({ body: { files } }).success).toBe(false);
    await S.deliver(CREATOR, id, { files: files.slice(1) });
    expect(h.db.delivery.rows).toHaveLength(20);
  });

  it('rejects a preview that is a full file, its own or another one', async () => {
    const id = await started();
    await expectRejected(id, [{ fileUrl: deliveryUrl(1), previewUrl: deliveryUrl(1) }]);
    await expectRejected(id, [{ fileUrl: deliveryUrl(1), previewUrl: deliveryUrl(2) }, { fileUrl: deliveryUrl(2) }]);
  });

  it('the client gets no fileUrl before release and gets it after', async () => {
    const id = await started();
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1), previewUrl: deliveryUrl(2) }, { fileUrl: deliveryUrl(3) }] });
    const before = await S.getBooking(CLIENT, id);
    expect(before.deliveries.map((d) => [d.fileUrl, d.previewUrl])).toEqual([[null, deliveryUrl(2)], [null, null]]);
    expect(JSON.stringify(before)).not.toContain(deliveryUrl(1));
    expect(JSON.stringify(before)).not.toContain(deliveryUrl(3));

    await S.approve(CLIENT, id);
    const after = await S.getBooking(CLIENT, id);
    expect(after.deliveries.map((d) => d.fileUrl)).toEqual([deliveryUrl(1), deliveryUrl(3)]);
  });

  it('an older row whose preview is the full file stays locked before release', async () => {
    const id = await started();
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1) }] });
    h.db.delivery.rows[0].previewUrl = `${deliveryUrl(1)}?size=small`;
    expect((await S.getBooking(CLIENT, id)).deliveries[0]).toMatchObject({ fileUrl: null, previewUrl: null });
  });

  it('a lesson may have no files, other offers may not', async () => {
    const id = await started('TEACH');
    await S.deliver(CREATOR, id, {});
    expect(h.db.booking.rows[0].status).toBe('DELIVERED');
    h.db = makeDb();
    await expectRejected(await started(), []);
  });
});
