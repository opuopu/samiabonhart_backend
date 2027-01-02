import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any, store: new Map<string, Buffer>(), read: null as any, put: null as any, emit: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../../src/realtime/io', async (actual) => ({ ...(await actual<object>()), emitToRoom: (...a: unknown[]) => h.emit(...a) }));
vi.mock('../../src/modules/Moderation/moderation.service', () => ({
  moderateUploads: vi.fn(),
  keyFromUrl: (url: string) => url.replace('https://cdn.test/', ''),
}));
vi.mock('../../src/modules/Upload/upload.service', async (actual) => ({
  ...(await actual<object>()),
  readStoredObject: (...a: unknown[]) => h.read(...a),
  putStoredObject: (...a: unknown[]) => h.put(...a),
}));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { makePreviewImage, UnreadableImageError } from '../../src/lib/previewImage';
import { runDeliveryPreviews } from '../../src/modules/Booking/booking.preview';
import * as S from '../../src/modules/Booking/booking.service';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';
const grey = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: '#808080' } });
const keyOf = (url: string) => url.replace('https://cdn.test/', '');
const row = (i = 0) => h.db.delivery.rows[i];

beforeEach(async () => {
  h.db = makeDb();
  h.store = new Map();
  h.emit = vi.fn();
  h.read = vi.fn(async (key: string) => {
    const bytes = h.store.get(key);
    if (!bytes) throw new Error('storage unavailable');
    return { bytes, contentType: 'image/jpeg' };
  });
  h.put = vi.fn(async (key: string, bytes: Buffer) => void h.store.set(key, bytes));
  process.env.S3_BUCKET = '';
  setPaymentProvider(makeProvider());
  clearBusinessRuleCache();
});

/** A delivered booking. Storage is switched on afterwards, so each test decides when previews run. */
async function delivered(files: { fileUrl: string; previewUrl?: string }[]) {
  await seed(h.db, { mode: 'FORME' });
  const { booking, cardCents } = await S.requestBooking(CLIENT, {
    offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true,
  } as any);
  await S.confirmCardHold(`pi_${booking.id}`, cardCents);
  await S.accept(CREATOR, booking.id);
  await S.onTheWay(CREATOR, booking.id);
  await S.checkIn(CREATOR, booking.id, h.db.booking.rows[0].sessionCode);
  await S.deliver(CREATOR, booking.id, { files });
  await new Promise((r) => setImmediate(r));
  process.env.S3_BUCKET = 'test-bucket';
  return booking.id as string;
}

describe('preview image', () => {
  it('is small, upright, and has no EXIF or location', async () => {
    const photo = await grey(3000, 2000)
      .withExif({ IFD0: { Make: 'SecretCam' }, IFD3: { GPSLatitude: '40/1 42/1 0/1', GPSLatitudeRef: 'N' } })
      .withMetadata({ orientation: 6 })
      .jpeg().toBuffer();
    expect((await sharp(photo).metadata()).exif).toBeDefined();
    const out = await makePreviewImage(photo);
    const meta = await sharp(out).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', width: 667, height: 1000 });
    expect([meta.exif, meta.xmp, meta.iptc, meta.icc, meta.orientation]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(out.includes('SecretCam')).toBe(false);
  });

  it.each([[3000, 2000], [1500, 3000], [1000, 1000], [300, 200]])('a %i x %i photo has the watermark in every ninth of the picture', async (w, hgt) => {
    const out = await makePreviewImage(await grey(w, hgt).jpeg().toBuffer());
    const { width, height } = await sharp(out).metadata();
    const cw = Math.floor(width! / 3);
    const ch = Math.floor(height! / 3);
    for (let i = 0; i < 9; i++) {
      const crop = await sharp(out).extract({ left: (i % 3) * cw, top: Math.floor(i / 3) * ch, width: cw, height: ch }).toBuffer();
      expect((await sharp(crop).stats()).channels[0].stdev).toBeGreaterThan(8);
    }
  });

  it('takes PNG and WebP, also see-through ones', async () => {
    const clear = sharp({ create: { width: 400, height: 300, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } });
    for (const photo of [await clear.clone().png().toBuffer(), await clear.clone().webp().toBuffer()]) {
      expect(await sharp(await makePreviewImage(photo)).metadata()).toMatchObject({ format: 'jpeg', width: 400, height: 300 });
    }
  });

  it('refuses broken files, other formats and far too many pixels', async () => {
    const good = await grey(800, 600).jpeg().toBuffer();
    const huge = await grey(9000, 9000).png().toBuffer();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="9" height="9"/></svg>');
    for (const bad of [Buffer.alloc(0), Buffer.from('not a picture at all'), svg, good.subarray(0, 300), Buffer.concat([good.subarray(0, 20), Buffer.alloc(500, 7)]), huge]) {
      await expect(makePreviewImage(bad)).rejects.toBeInstanceOf(UnreadableImageError);
    }
  });
});

describe('previews of a delivery', () => {
  it('the client gets the preview and never the full address or key before release', async () => {
    const id = await delivered([{ fileUrl: deliveryUrl(1) }]);
    h.store.set(keyOf(deliveryUrl(1)), await grey(1600, 1200).jpeg().toBuffer());
    expect((await S.getBooking(CLIENT, id)).deliveries[0]).toMatchObject({ fileUrl: null, previewUrl: null });
    expect(await runDeliveryPreviews()).toBe(1);

    const answer = await S.getBooking(CLIENT, id);
    const [d] = answer.deliveries;
    expect(d.fileUrl).toBeNull();
    expect(d.previewUrl).toMatch(/^https:\/\/cdn\.test\/users\/creator-user-1\/delivery\/[0-9a-f-]{36}\.jpg$/);
    const fileId = keyOf(deliveryUrl(1)).split('/').pop()!.replace('.jpg', '');
    expect(JSON.stringify(answer)).not.toContain(fileId);
    for (const k of ['previewKey', 'previewAttempts', 'previewRetryAt']) expect(d).not.toHaveProperty(k);
    expect(h.store.get(keyOf(d.previewUrl!))!.equals(h.store.get(keyOf(deliveryUrl(1)))!)).toBe(false);
    // The live message names the booking only.
    expect(h.emit).toHaveBeenCalledWith(expect.stringContaining(CLIENT), 'booking:updated', { bookingId: id });

    await expect(S.getBooking('someone-else', id)).rejects.toMatchObject({ statusCode: 403 });
    await S.approve(CLIENT, id);
    expect((await S.getBooking(CLIENT, id)).deliveries[0].fileUrl).toBe(deliveryUrl(1));
  });

  it('a retry after a failure uses the same key, and a made preview is not made again', async () => {
    await delivered([{ fileUrl: deliveryUrl(1) }]);
    expect(await runDeliveryPreviews()).toBe(0); // storage is down
    const key = row().previewKey;
    expect(row()).toMatchObject({ previewUrl: null, previewAttempts: 1 });
    h.store.set(keyOf(deliveryUrl(1)), await grey(800, 600).jpeg().toBuffer());
    expect(await runDeliveryPreviews()).toBe(0); // too soon
    expect(await runDeliveryPreviews(inHours(1))).toBe(1);
    expect(await runDeliveryPreviews(inHours(99))).toBe(0);
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(h.put.mock.calls[0][0]).toBe(key);
    expect(h.store.size).toBe(2);
    expect(h.db.delivery.rows).toHaveLength(1);
  });

  it('two runs at once make one preview', async () => {
    await delivered([{ fileUrl: deliveryUrl(1) }]);
    h.store.set(keyOf(deliveryUrl(1)), await grey(800, 600).jpeg().toBuffer());
    const made = await Promise.all([runDeliveryPreviews(), runDeliveryPreviews()]);
    expect(made.sort()).toEqual([0, 1]);
    expect(h.put).toHaveBeenCalledTimes(1);
  });

  it('a broken or too large photo is tried once and does not stop the next one', async () => {
    const id = await delivered([{ fileUrl: deliveryUrl(1) }, { fileUrl: deliveryUrl(2) }, { fileUrl: deliveryUrl(3) }]);
    h.store.set(keyOf(deliveryUrl(1)), Buffer.from('broken broken broken'));
    h.store.set(keyOf(deliveryUrl(3)), await grey(800, 600).jpeg().toBuffer());
    const read = h.read.getMockImplementation();
    h.read.mockImplementation((key: string) => (key === keyOf(deliveryUrl(2)) ? Promise.resolve(null) : read(key)));
    expect(await runDeliveryPreviews()).toBe(1);
    expect(await runDeliveryPreviews(inHours(999))).toBe(0);
    expect(h.read).toHaveBeenCalledTimes(3);
    expect((await S.getBooking(CLIENT, id)).deliveries.map((d) => !!d.previewUrl)).toEqual([false, false, true]);
  });

  it('gives up after a fixed number of tries', async () => {
    await delivered([{ fileUrl: deliveryUrl(1) }]);
    for (let i = 1; i <= 20; i++) await runDeliveryPreviews(inHours(i * 24));
    expect(h.read).toHaveBeenCalledTimes(8);
  });

  it('leaves videos, previews from the app and released bookings alone, and replaces a preview that is the full file', async () => {
    const id = await delivered([
      { fileUrl: deliveryUrl(1).replace('.jpg', '.mp4') },
      { fileUrl: deliveryUrl(2), previewUrl: deliveryUrl(3) },
      { fileUrl: deliveryUrl(4) },
    ]);
    row(2).previewUrl = `${deliveryUrl(4)}?size=small`;
    h.store.set(keyOf(deliveryUrl(4)), await grey(800, 600).jpeg().toBuffer());
    expect(await runDeliveryPreviews()).toBe(1);
    const got = (await S.getBooking(CLIENT, id)).deliveries.map((d) => d.previewUrl);
    expect(got.slice(0, 2)).toEqual([null, deliveryUrl(3)]);
    expect(got[2]).toBe(`https://cdn.test/${row(2).previewKey}`);

    row(2).previewUrl = null;
    row(2).previewAttempts = 0;
    await S.approve(CLIENT, id);
    expect(await runDeliveryPreviews(inHours(99))).toBe(0);
  });

  it('delivering starts it in the background, and storage that hangs does not hold the delivery up', async () => {
    h.read.mockImplementation(() => new Promise(() => undefined));
    const id = await delivered([]).catch(() => null);
    expect(id).toBeNull(); // no files: the booking is still open to deliver
    process.env.S3_BUCKET = 'test-bucket';
    const out = await S.deliver(CREATOR, h.db.booking.rows[0].id, { files: [{ fileUrl: deliveryUrl(1) }] });
    expect(out.status).toBe('DELIVERED');
    await vi.waitFor(() => expect(h.read).toHaveBeenCalledTimes(1));
  });
});
