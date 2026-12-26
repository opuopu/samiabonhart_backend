import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../../src/lib/email', () => ({ sendEmail: vi.fn().mockResolvedValue(true) }));
vi.mock('../../src/modules/Moderation/moderation.service', () => ({ moderateUploads: vi.fn() }));

import config from '../../src/config';
import { runAutoRelease, runAutoReleaseReminders, runPayouts } from '../../src/jobs/bookingJobs';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { sendEmail } from '../../src/lib/email';
import { AdminService } from '../../src/modules/Admin/admin.service';
import { notify } from '../../src/lib/notify';
import { canTransition } from '../../src/modules/Booking/booking.machine';
import * as S from '../../src/modules/Booking/booking.service';
import { BookingValidation } from '../../src/modules/Booking/booking.validation';
import { bookingBalance } from '../../src/modules/Payment/payment.ledger';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const ledger = (id: string) => h.db.ledgerEntry.rows.filter((e: any) => e.bookingId === id);
const sent = (user: string, type: string) => vi.mocked(notify).mock.calls.filter((c) => c[0] === user && c[1] === type);
const flush = () => new Promise((r) => setTimeout(r, 0));
const change = { reason: 'MUSIC' as const, details: 'Please use a calmer track' };

beforeEach(async () => {
  h.db = makeDb();
  setPaymentProvider(makeProvider());
  clearBusinessRuleCache();
  vi.mocked(notify).mockClear();
  vi.mocked(sendEmail).mockClear();
  await seed(h.db);
});

/** A booking in STARTED, ready to deliver. */
async function started() {
  const { booking, cardCents } = await S.requestBooking(CLIENT, {
    offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'CREATOR_SPOT', agree: true,
  } as any);
  await S.confirmCardHold(`pi_${booking.id}`, cardCents);
  await S.accept(CREATOR, booking.id);
  await S.checkIn(CREATOR, booking.id, row(booking.id).sessionCode);
  return booking.id as string;
}

/** Delivered at `at` with one full file and one preview. */
async function delivered(at = new Date()) {
  const id = await started();
  await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1), previewUrl: deliveryUrl(2) }] }, at);
  return id;
}

describe('ask for a change', () => {
  it('holds the money, stores the round and tells the creator', async () => {
    const id = await delivered();
    const out = await S.requestChange(CLIENT, id, change);
    expect(out).toEqual({ status: 'CHANGES_REQUESTED', changeRounds: 1, changeRoundsMax: 2, changeRoundsLeft: 1 });
    expect(row(id)).toMatchObject({ status: 'CHANGES_REQUESTED', changeRounds: 1 });
    expect(row(id).releasedAt ?? null).toBeNull();
    expect(h.db.changeRequest.rows).toHaveLength(1);
    expect(h.db.changeRequest.rows[0]).toMatchObject({ bookingId: id, round: 1, reason: 'MUSIC', details: change.details, requestedById: CLIENT, answeredAt: null });
    // No money moved: nothing released, no transfer scheduled.
    expect(ledger(id).filter((e: any) => ['RELEASE', 'TRANSFER', 'REFUND'].includes(e.kind))).toHaveLength(0);
    await flush();
    expect(sent(CREATOR, 'booking.change_requested')).toHaveLength(1);
    expect(sent(CREATOR, 'booking.change_requested')[0][2]).toMatchObject({ bookingId: id, round: 1, reason: 'MUSIC' });
  });

  it('allows 2 rounds per booking and refuses the third', async () => {
    const id = await delivered();
    await S.requestChange(CLIENT, id, change);
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(3) }] });
    const second = await S.requestChange(CLIENT, id, { reason: 'CROP', details: 'Crop it tighter' });
    expect(second).toMatchObject({ changeRounds: 2, changeRoundsLeft: 0 });
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(4) }] });

    await expect(S.requestChange(CLIENT, id, change)).rejects.toMatchObject({ statusCode: 409, code: 'CHANGE_ROUNDS_USED' });
    expect(row(id)).toMatchObject({ status: 'DELIVERED', changeRounds: 2 });
    expect(h.db.changeRequest.rows.map((c: any) => c.round)).toEqual([1, 2]);
    // Each delivery carries its round; both requests are marked answered.
    expect(h.db.delivery.rows.map((d: any) => d.round)).toEqual([1, 2, 3]);
    expect(h.db.changeRequest.rows.every((c: any) => c.answeredAt instanceof Date)).toBe(true);
    // The client can still approve or report.
    await S.approve(CLIENT, id);
    expect(row(id).status).toBe('RELEASED');
  });

  it('two requests at the same moment use one round', async () => {
    const id = await delivered();
    const out = await Promise.allSettled([S.requestChange(CLIENT, id, change), S.requestChange(CLIENT, id, change)]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(out.find((o) => o.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect(row(id).changeRounds).toBe(1);
    expect(h.db.changeRequest.rows).toHaveLength(1);
  });

  it('only the client may ask', async () => {
    const id = await delivered();
    await expect(S.requestChange(CREATOR, id, change)).rejects.toMatchObject({ statusCode: 403 });
    await expect(S.requestChange('stranger', id, change)).rejects.toMatchObject({ statusCode: 403 });
    expect(row(id)).toMatchObject({ status: 'DELIVERED', changeRounds: 0 });
    expect(h.db.changeRequest.rows).toHaveLength(0);
  });

  it('only on a delivery that waits for review', async () => {
    const id = await started();
    await expect(S.requestChange(CLIENT, id, change)).rejects.toMatchObject({ statusCode: 409 }); // STARTED
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(1) }] });
    await S.requestChange(CLIENT, id, change);
    await expect(S.requestChange(CLIENT, id, change)).rejects.toMatchObject({ statusCode: 409 }); // already asked
    await S.openDispute(CLIENT, id, 'Creator stopped answering', { asClientId: CLIENT });
    await expect(S.requestChange(CLIENT, id, change)).rejects.toMatchObject({ statusCode: 409 }); // DISPUTED

    const other = await delivered();
    await S.approve(CLIENT, other);
    await expect(S.requestChange(CLIENT, other, change)).rejects.toMatchObject({ statusCode: 409 }); // RELEASED
    expect(row(other).changeRounds).toBe(0);
  });

  it('not after the review window closed', async () => {
    const id = await delivered();
    await expect(S.requestChange(CLIENT, id, change, inHours(73))).rejects.toMatchObject({ statusCode: 400 });
    expect(row(id).status).toBe('DELIVERED');
  });

  it('checks the body: reason from the list, details 1 to 1000, no contact details', async () => {
    const ok = (body: unknown) => BookingValidation.requestChange.safeParse({ body }).success;
    expect(ok(change)).toBe(true);
    expect(ok({ reason: 'COLOR', details: 'x' })).toBe(false);
    expect(ok({ reason: 'EDIT' })).toBe(false);
    expect(ok({ reason: 'EDIT', details: '   ' })).toBe(false);
    expect(ok({ reason: 'EDIT', details: 'x'.repeat(1001) })).toBe(false);
    expect(ok({ reason: 'OTHER', details: 'x'.repeat(1000) })).toBe(true);
    const id = await delivered();
    await expect(S.requestChange(CLIENT, id, { reason: 'OTHER', details: 'Send it to me on WhatsApp 555 123 4567' })).rejects.toMatchObject({ statusCode: 400 });
    expect(row(id).status).toBe('DELIVERED');
  });

  it('the client cannot approve while a change is requested; only the creator can deliver again', async () => {
    const id = await delivered();
    await S.requestChange(CLIENT, id, change);
    expect(canTransition('CHANGES_REQUESTED', 'RELEASED')).toBe(false);
    await expect(S.approve(CLIENT, id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(S.deliver(CLIENT, id, { files: [{ fileUrl: deliveryUrl(3) }] })).rejects.toMatchObject({ statusCode: 403 });
    await expect(S.deliver(CREATOR, id, {})).rejects.toMatchObject({ statusCode: 400 }); // a new version needs files
    expect(row(id).status).toBe('CHANGES_REQUESTED');
    expect(ledger(id).filter((e: any) => e.kind === 'RELEASE')).toHaveLength(0);
  });

  it('the creator cannot deliver twice in a row', async () => {
    const id = await delivered();
    await expect(S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(3) }] })).rejects.toMatchObject({ statusCode: 409 });
    expect(h.db.delivery.rows).toHaveLength(1);
  });
});

describe('delivery note', () => {
  const files = (n: number) => [{ fileUrl: deliveryUrl(n) }];

  it('is stored per round and returned to both sides', async () => {
    const id = await started();
    await S.deliver(CREATOR, id, { files: files(1), note: '  Here are your clips  ' });
    await S.requestChange(CLIENT, id, change);
    await S.deliver(CREATOR, id, { files: files(3), note: 'Calmer track added' });
    await S.requestChange(CLIENT, id, change);
    await S.deliver(CREATOR, id, { files: files(4) });

    const expected = [{ round: 1, note: 'Here are your clips' }, { round: 2, note: 'Calmer track added' }, { round: 3, note: null }];
    for (const user of [CLIENT, CREATOR]) {
      const b = await S.getBooking(user, id);
      expect(b.deliveryNotes).toMatchObject(expected);
      expect(b.deliveryNotes.every((n) => n.createdAt instanceof Date)).toBe(true);
      expect(b.creatorUserId).toBe(CREATOR);
    }
  });

  it('refuses contact details and more than 1000 characters', async () => {
    const id = await started();
    await expect(S.deliver(CREATOR, id, { files: files(1), note: 'Text me on WhatsApp 555 123 4567' })).rejects.toMatchObject({ statusCode: 400 });
    expect(row(id).status).toBe('STARTED');
    expect(h.db.delivery.rows).toHaveLength(0);
    const ok = (note: string) => BookingValidation.deliver.safeParse({ body: { files: files(1), note } }).success;
    expect(ok('x'.repeat(1000))).toBe(true);
    expect(ok('x'.repeat(1001))).toBe(false);
  });
});

describe('auto-release with change rounds', () => {
  it('never releases while a change is requested, however long it takes', async () => {
    const id = await delivered();
    await S.requestChange(CLIENT, id, change);
    expect(await runAutoRelease(inHours(73))).toBe(0);
    expect(await runAutoRelease(inHours(24 * 30))).toBe(0);
    expect(await runAutoReleaseReminders(inHours(49))).toBe(0);
    expect(row(id).status).toBe('CHANGES_REQUESTED');
    expect(ledger(id).filter((e: any) => e.kind === 'RELEASE' || e.kind === 'TRANSFER')).toHaveLength(0);
    expect(await runPayouts(inHours(24 * 30))).toBe(0);
  });

  it('a new delivery restarts the 72h clock', async () => {
    const id = await delivered();
    await S.requestChange(CLIENT, id, change, inHours(60));
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(3) }] }, inHours(70));
    expect(row(id).deliveredAt.getTime()).toBe((await S.getBooking(CLIENT, id)).autoReleaseAt!.getTime() - 72 * 3_600_000);

    expect(await runAutoRelease(inHours(73))).toBe(0); // 73h after the first delivery, 3h after the new one
    expect(await runAutoRelease(inHours(141))).toBe(0); // 71h after the new one
    expect(row(id).status).toBe('DELIVERED');
    expect(await runAutoRelease(inHours(143))).toBe(1);
    expect(await runAutoRelease(inHours(143))).toBe(0);
    expect(row(id).status).toBe('RELEASED');
    expect(ledger(id).filter((e: any) => e.kind === 'TRANSFER')).toHaveLength(1);
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
  });

  it('an auto-release picked for an older delivery does not release the new one', async () => {
    const id = await delivered();
    await S.requestChange(CLIENT, id, change, inHours(60));
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(3) }] }, inHours(70));
    // The job chose this booking for the first delivery's cut-off, then the new delivery landed.
    await expect(S.releaseBooking(id, null, { deliveredBy: inHours(1) })).rejects.toMatchObject({ statusCode: 409 });
    expect(row(id).status).toBe('DELIVERED');
    expect(ledger(id).filter((e: any) => e.kind === 'RELEASE')).toHaveLength(0);
  });

  it('reminds the client again, once, for the new delivery', async () => {
    const id = await delivered();
    expect(await runAutoReleaseReminders(inHours(49))).toBe(1);
    await S.requestChange(CLIENT, id, change, inHours(60));
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(3) }] }, inHours(70));
    expect(await runAutoReleaseReminders(inHours(100))).toBe(0); // 30h after the new delivery: too early
    expect(await runAutoReleaseReminders(inHours(119))).toBe(1);
    expect(await runAutoReleaseReminders(inHours(120))).toBe(0);
    expect(sent(CLIENT, 'payment.auto_release_reminder')).toHaveLength(2);
    expect(sent(CLIENT, 'payment.auto_release_reminder')[1][2]).toMatchObject({ bookingId: id, releasesAt: new Date(row(id).deliveredAt.getTime() + 72 * 3_600_000).toISOString() });
  });
});

describe('downloads and release', () => {
  it('the client gets previews only until payment is released, in every round', async () => {
    const id = await delivered();
    const leaks = (v: unknown) => [deliveryUrl(1), deliveryUrl(3)].some((u) => JSON.stringify(v).includes(u));

    const first = await S.getBooking(CLIENT, id);
    expect(first.downloadsUnlocked).toBe(false);
    expect(first.deliveries.map((d) => [d.round, d.fileUrl, d.previewUrl])).toEqual([[1, null, deliveryUrl(2)]]);
    expect(leaks(first)).toBe(false);

    await S.requestChange(CLIENT, id, change);
    const asked = await S.getBooking(CLIENT, id);
    expect(asked).toMatchObject({ status: 'CHANGES_REQUESTED', changeRounds: 1, changeRoundsLeft: 1, changeRoundsMax: 2, autoReleaseAt: null, downloadsUnlocked: false });
    expect(asked.changeRequests).toMatchObject([{ round: 1, reason: 'MUSIC', details: change.details, answeredAt: null }]);
    expect(leaks(asked)).toBe(false);

    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(3), previewUrl: deliveryUrl(4) }] });
    const again = await S.getBooking(CLIENT, id);
    expect(again.deliveries.map((d) => [d.round, d.fileUrl, d.previewUrl])).toEqual([[1, null, deliveryUrl(2)], [2, null, deliveryUrl(4)]]);
    expect(again.autoReleaseAt).toBeInstanceOf(Date);
    expect(leaks(again)).toBe(false);
    // The list never carries files at all.
    expect(leaks(await S.listBookings(CLIENT, 'client'))).toBe(false);

    // The creator always sees the own files and the request.
    const mine = await S.getBooking(CREATOR, id);
    expect(mine.downloadsUnlocked).toBe(true);
    expect(mine.deliveries.map((d) => d.fileUrl)).toEqual([deliveryUrl(1), deliveryUrl(3)]);
    expect(mine.changeRequests).toHaveLength(1);
    expect(mine).toMatchObject({ changeRounds: 1, changeRoundsLeft: 1 });

    await S.approve(CLIENT, id);
    const after = await S.getBooking(CLIENT, id);
    expect(after.downloadsUnlocked).toBe(true);
    expect(after.deliveries.map((d) => d.fileUrl)).toEqual([deliveryUrl(1), deliveryUrl(3)]);
  });

  it('a disputed booking keeps the files locked', async () => {
    const id = await delivered();
    await S.openDispute(CLIENT, id, 'Not what we agreed', { asClientId: CLIENT });
    const b = await S.getBooking(CLIENT, id);
    expect(b.downloadsUnlocked).toBe(false);
    expect(b.deliveries[0].fileUrl).toBeNull();
  });

  it('release is idempotent: approving twice pays the creator once', async () => {
    const id = await delivered();
    await S.approve(CLIENT, id);
    await expect(S.approve(CLIENT, id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(S.releaseBooking(id, null)).rejects.toMatchObject({ statusCode: 409 });
    expect(await runAutoRelease(inHours(73))).toBe(0);
    expect(ledger(id).filter((e: any) => e.kind === 'RELEASE')).toHaveLength(1);
    expect(ledger(id).filter((e: any) => e.kind === 'TRANSFER')).toHaveLength(1);
    expect(ledger(id).find((e: any) => e.kind === 'TRANSFER').amountCents).toBe(row(id).creatorCents);
    expect(h.db.bookingEvent.rows.filter((e: any) => e.bookingId === id && e.to === 'RELEASED')).toHaveLength(1);
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
    await flush();
    expect(sent(CREATOR, 'payment.released')).toHaveLength(1);
  });

  it('approve and auto-release at the same moment release once', async () => {
    const id = await delivered();
    const out = await Promise.allSettled([S.approve(CLIENT, id), S.releaseBooking(id, null)]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(ledger(id).filter((e: any) => e.kind === 'TRANSFER')).toHaveLength(1);
  });

  it('the payout goes out within 48h of the release', async () => {
    const id = await delivered();
    await S.approve(CLIENT, id);
    const t = ledger(id).find((e: any) => e.kind === 'TRANSFER');
    expect(t.scheduledFor.getTime() - Date.now()).toBeLessThanOrEqual(48 * 3_600_000);
  });
});

describe('admin booking detail', () => {
  it('shows the change requests, rounds left, auto-release time and full file URLs', async () => {
    const id = await delivered();
    await S.requestChange(CLIENT, id, change);
    // The fake database has no relations: add the ones the admin query includes.
    const withRelations = () => ({ ...row(id), events: [], messages: [], ledger: ledger(id), reviews: [], reports: [], deliveries: h.db.delivery.rows });
    const read = async () => {
      vi.spyOn(h.db.booking, 'findUnique').mockResolvedValueOnce(withRelations());
      return AdminService.bookingDetail(id);
    };

    const asked = await read();
    expect(asked).toMatchObject({ changeRounds: 1, changeRoundsMax: 2, changeRoundsLeft: 1, autoReleaseAt: null });
    expect(asked.changeRequests).toEqual((await S.getBooking(CLIENT, id)).changeRequests);
    expect(asked.changeRequests).toMatchObject([{ round: 1, reason: 'MUSIC', details: change.details, answeredAt: null }]);

    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(3) }] });
    const again = await read();
    expect(again.autoReleaseAt).toEqual((await S.getBooking(CLIENT, id)).autoReleaseAt);
    expect(again.autoReleaseAt).toBeInstanceOf(Date);
    expect(again.deliveries.map((d) => d.fileUrl)).toEqual([deliveryUrl(1), deliveryUrl(3)]);
  });
});

describe('report a problem', () => {
  it('pauses the payment and copies the report to the support inbox from config', async () => {
    const id = await delivered();
    await S.openDispute(CLIENT, id, 'The video is not what we agreed', { asClientId: CLIENT });
    expect(row(id).status).toBe('DISPUTED');
    expect(config.support_email).toBe('hello@getmakora.app');
    expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(1);
    const mail = vi.mocked(sendEmail).mock.calls[0][0];
    expect(mail.to).toBe(config.support_email);
    expect(mail.subject).toContain(id);
    expect(mail.text).toContain('The video is not what we agreed');
    expect(mail.text).toContain('Reported by: client');
    expect(await runAutoRelease(inHours(73))).toBe(0);
  });

  it('works while a change is requested, and a failed email never fails the report', async () => {
    const id = await delivered();
    await S.requestChange(CLIENT, id, change);
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error('mail down'));
    await S.openDispute(CLIENT, id, 'No new version came', { asClientId: CLIENT });
    await flush();
    expect(row(id).status).toBe('DISPUTED');
  });
});

describe('notifications', () => {
  it('delivered and new version go to the client, approved to the creator', async () => {
    const id = await delivered();
    await flush();
    expect(sent(CLIENT, 'booking.delivered')).toHaveLength(1);
    await S.requestChange(CLIENT, id, change);
    await S.deliver(CREATOR, id, { files: [{ fileUrl: deliveryUrl(3) }] });
    await flush();
    expect(sent(CLIENT, 'booking.delivered')).toHaveLength(2);
    expect(sent(CLIENT, 'booking.delivered')[1][2]).toMatchObject({ bookingId: id, round: 2 });
    await S.approve(CLIENT, id);
    await flush();
    expect(sent(CREATOR, 'payment.released')).toHaveLength(1);
  });
});
