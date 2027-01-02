import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed, table } from './fakes';

const h = vi.hoisted(() => ({ db: null as any, notify: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: (...a: unknown[]) => h.notify(...a) }));
vi.mock('../../src/modules/Booking/booking.preview', async (actual) => ({ ...(await actual<object>()), previewsSoon: vi.fn() }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { mayDecideDisputes } from '../../src/modules/Admin/admin.audit';
import { AdminService } from '../../src/modules/Admin/admin.service';
import * as S from '../../src/modules/Booking/booking.service';
import { createShare, getShared } from '../../src/modules/Booking/booking.share';
import { setModerationProvider } from '../../src/modules/Moderation/moderation.provider';
import { ModerationAdminService } from '../../src/modules/Moderation/moderation.service';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';
import { MediaRoutes } from '../../src/modules/Upload/upload.route';

const CLIENT = 'client-1';
const CREATOR = '0b7c1c1e-1111-4222-8333-123456789abc';
const FULL = deliveryUrl(1, CREATOR);
const PREVIEW = deliveryUrl(2, CREATOR);
const VIDEO = deliveryUrl(3, CREATOR).replace('.jpg', '.mp4');
const keyOf = (url: string) => url.replace('https://cdn.test/', '');
const app = express().use('/media', MediaRoutes);
/** What somebody without a login gets at the plain address. */
const open = async (url: string) => (await request(app).get(`/media/${keyOf(url)}`)).status;

const scan = vi.fn();

function expectSigned(url: string | null, plain: string) {
  const u = new URL(url!);
  expect(u.origin + u.pathname).toBe(`https://storage.example.test/media/${keyOf(plain)}`);
  expect(u.searchParams.get('X-Amz-Expires')).toBe('3600');
  expect(u.searchParams.get('X-Amz-Signature')).toBeTruthy();
}

beforeEach(() => {
  vi.stubEnv('S3_ENDPOINT', 'https://storage.example.test');
  vi.stubEnv('S3_BUCKET', 'media');
  vi.stubEnv('S3_ACCESS_KEY_ID', 'id');
  vi.stubEnv('S3_SECRET_ACCESS_KEY', 'secret');
  h.notify = vi.fn().mockResolvedValue(null);
  h.db = makeDb();
  h.db.portfolioItem = table('portfolioItem', undefined, { creator: (p) => h.db.creatorProfile.rows.filter((c: any) => c.id === p.creatorId) });
  h.db.inspirationItem = table('inspirationItem');
  h.db.moderationItem = Object.assign(table('moderationItem', () => ({ status: 'PENDING', aiStatus: null })), {
    upsert: async ({ create }: any) => h.db.moderationItem.create({ data: create }),
  });
  scan.mockReset().mockResolvedValue([]);
  setModerationProvider({ name: 'fake', scanImage: scan });
  setPaymentProvider(makeProvider());
  clearBusinessRuleCache();
});
afterEach(() => {
  setModerationProvider(undefined);
  vi.unstubAllEnvs();
});

async function requested() {
  await seed(h.db, { mode: 'FORME' });
  h.db.creatorProfile.rows[0].userId = CREATOR;
  const user = h.db.user.rows.find((u: any) => u.id === 'creator-user-1');
  if (user) user.id = CREATOR;
  const { booking, cardCents } = await S.requestBooking(CLIENT, {
    offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true,
  } as any);
  await S.confirmCardHold(`pi_${booking.id}`, cardCents);
  return booking.id as string;
}
async function started() {
  const id = await requested();
  await S.accept(CREATOR, id);
  await S.onTheWay(CREATOR, id);
  await S.checkIn(CREATOR, id, h.db.booking.rows[0].sessionCode);
  return id;
}
async function delivered() {
  const id = await started();
  await S.deliver(CREATOR, id, { files: [{ fileUrl: FULL, previewUrl: PREVIEW }, { fileUrl: VIDEO }] });
  return id;
}
const files = async (userId: string, id: string) => (await S.getBooking(userId, id)).deliveries;

describe('full delivery files', () => {
  it('never open at the plain address, before or after the release; the preview does', async () => {
    expect(await open(FULL)).toBe(404);
    const id = await started();
    expect(await open(FULL)).toBe(404); // uploaded, not delivered yet
    await S.deliver(CREATOR, id, { files: [{ fileUrl: FULL, previewUrl: PREVIEW }, { fileUrl: VIDEO }] });
    expect([await open(FULL), await open(VIDEO), await open(PREVIEW)]).toEqual([404, 404, 302]);
    await S.approve(CLIENT, id);
    expect([await open(FULL), await open(VIDEO), await open(PREVIEW)]).toEqual([404, 404, 302]);
  });

  it('an older row that names the full file as preview does not open it', async () => {
    const id = await delivered();
    h.db.delivery.rows[0].previewUrl = `${FULL}?size=small`;
    expect(await open(FULL)).toBe(404);
    expect((await files(CREATOR, id))[0].previewUrl).toBeNull();
  });

  it('the client gets signed addresses only after the release', async () => {
    const id = await delivered();
    const before = await files(CLIENT, id);
    expect(before.map((d) => [d.fileUrl, d.previewUrl, d.kind])).toEqual([[null, PREVIEW, 'photo'], [null, null, 'video']]);
    expect(JSON.stringify(before)).not.toContain(keyOf(FULL));
    await S.approve(CLIENT, id);
    const after = await files(CLIENT, id);
    expectSigned(after[0].fileUrl, FULL);
    expectSigned(after[1].fileUrl, VIDEO);
    expect(after[0].previewUrl).toBe(PREVIEW);
  });

  it('the creator gets signed addresses at once, and the plain address stays in the database', async () => {
    const id = await delivered();
    expectSigned((await files(CREATOR, id))[0].fileUrl, FULL);
    expect(h.db.delivery.rows.map((d: any) => d.fileUrl)).toEqual([FULL, VIDEO]);
  });

  it.each(['EXPIRED', 'REFUNDED', 'DISPUTED'])('a %s booking gives the client no file', async (status) => {
    const id = await delivered();
    h.db.booking.rows[0].status = status;
    expect((await files(CLIENT, id)).map((d) => d.fileUrl)).toEqual([null, null]);
    expect(await open(FULL)).toBe(404);
  });

  it('an outsider gets no booking, and notices carry no address', async () => {
    const id = await delivered();
    await expect(S.getBooking('somebody-else', id)).rejects.toMatchObject({ statusCode: 403 });
    await S.approve(CLIENT, id);
    expect(h.notify).toHaveBeenCalled();
    expect(JSON.stringify(h.notify.mock.calls)).not.toContain('/delivery/');
  });

  it('the share link shows no files', async () => {
    const id = await started();
    const { token } = await createShare(CLIENT, id);
    await S.deliver(CREATOR, id, { files: [{ fileUrl: FULL }] });
    const shared = await getShared(token).catch((e) => ({ message: e.message }));
    expect(JSON.stringify(shared)).not.toMatch(/delivery\/|fileUrl/);
  });

  it('a signed address sent back as a file is refused', async () => {
    const id = await delivered();
    const signed = (await files(CREATOR, id))[0].fileUrl!;
    await S.requestChange(CLIENT, id, { reason: 'EDIT', details: 'A bit brighter please' } as any);
    const query = signed.slice(signed.indexOf('?'));
    for (const fileUrl of [signed, `${FULL}${query}`])
      await expect(S.deliver(CREATOR, id, { files: [{ fileUrl }] })).rejects.toMatchObject({ statusCode: 400 });
    expect(h.db.delivery.rows).toHaveLength(2);
  });
});

describe('the same file shown on the profile', () => {
  it('opens while it is in the portfolio, and closes when it is taken out', async () => {
    await delivered();
    await h.db.portfolioItem.create({ data: { creatorId: h.db.creatorProfile.rows[0].id, mediaUrl: FULL } });
    expect([await open(FULL), await open(VIDEO)]).toEqual([302, 404]);
    h.db.portfolioItem.rows.length = 0;
    expect(await open(FULL)).toBe(404);
  });

  it('somebody else naming the address does not open it', async () => {
    await delivered();
    await h.db.inspirationItem.create({ data: { userId: CLIENT, mediaUrl: FULL } });
    await h.db.creatorProfile.create({ data: { id: 'other', userId: 'other-user' } });
    await h.db.portfolioItem.create({ data: { creatorId: 'other', mediaUrl: FULL } });
    expect(await open(FULL)).toBe(404);
  });

  it.each(['avatar', 'cover', 'portfolio', 'inspiration'])('%s uploads open as before', async (purpose) => {
    expect(await open(FULL.replace('/delivery/', `/${purpose}/`))).toBe(302);
  });
});

describe('admins', () => {
  it('only the roles that decide disputes get the full files', () => {
    const may = (adminRole: string) => mayDecideDisputes({ locals: { adminRole } } as any);
    expect(['OWNER', 'ADMIN', 'SUPPORT', 'DEVELOPER'].map(may)).toEqual([true, true, false, false]);
  });

  it('booking detail', async () => {
    const id = await delivered();
    const row = { ...h.db.booking.rows[0], events: [], messages: [], ledger: [], reviews: [], reports: [], deliveries: h.db.delivery.rows };
    const detail = async (fullFiles: boolean) => {
      vi.spyOn(h.db.booking, 'findUnique').mockResolvedValueOnce(row);
      return (await AdminService.bookingDetail(id, fullFiles)).deliveries[0];
    };
    expectSigned((await detail(true)).fileUrl, FULL);
    expect(await detail(false)).toMatchObject({ fileUrl: null, previewUrl: PREVIEW });
  });

  it('moderation queue, and the scan reads the file by a signed address', async () => {
    await delivered();
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2));
    const scanned = scan.mock.calls.map(([a]) => a).find((a) => a.key === keyOf(FULL));
    expectSigned(scanned.url, FULL);

    const urls = async (fullFiles: boolean) => {
      const { rows } = await ModerationAdminService.list({ skip: 0, limit: 20 } as any, {}, fullFiles);
      return Object.fromEntries(rows.map((r: any) => [r.storageKey, r.url]));
    };
    const admin = await urls(true);
    expectSigned(admin[keyOf(FULL)], FULL);
    expect(admin[keyOf(PREVIEW)]).toBe(PREVIEW);
    const support = await urls(false);
    expect([support[keyOf(FULL)], support[keyOf(PREVIEW)]]).toEqual([null, PREVIEW]);
  });
});
