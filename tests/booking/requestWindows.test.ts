import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', async (orig) => ({ ...(await orig<object>()), notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../../src/lib/email', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));

import { runAcceptRecovery, runExpiry, runTakenCleanup, runVoidRetries } from '../../src/jobs/bookingJobs';
import { buildPolicyText } from '../../src/lib/ai/policy';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { fmtTimeLeft } from '../../src/lib/duration';
import { notify, pushDelivery } from '../../src/lib/notify';
import * as S from '../../src/modules/Booking/booking.service';
import { BookingValidation, windowQuery } from '../../src/modules/Booking/booking.validation';
import { quoteWindow, TWindowRules, windowFor } from '../../src/modules/Booking/booking.window';
import { isAvailableNow, runAvailableNowOff, runAvailableNowResume } from '../../src/modules/CreatorProfile/availableNow';
import { CreatorProfileService } from '../../src/modules/CreatorProfile/creatorProfile.service';
import { getCreatorStats } from '../../src/modules/CreatorProfile/creatorProfile.stats';
import { creditBalance } from '../../src/modules/Credit/credit.service';
import { bookingBalance } from '../../src/modules/Payment/payment.ledger';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const MIN = 60_000;
const CLIENT = 'client-1';
let provider: ReturnType<typeof makeProvider>;

const at = (minutes: number, from = new Date()) => new Date(from.getTime() + minutes * MIN);
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const group = () => h.db.bookingGroup.rows[0];
const creatorRow = (n: number) => h.db.creatorProfile.rows.find((c: any) => c.id === `creator-${n}`);
const calls = (name: string) => provider.calls.filter((c) => c.name === name);
const told = (user: string, type: string) => vi.mocked(notify).mock.calls.filter((c) => c[0] === user && c[1] === type);
const user = (n: number) => `creator-user-${n}`;

async function addCreator(n: number) {
  await h.db.user.create({ data: { id: user(n), email: `k${n}@x.io`, idStatus: 'VERIFIED', blueCheck: true } });
  await h.db.creatorProfile.create({ data: { id: `creator-${n}`, userId: user(n), displayName: `C${n}`, status: 'APPROVED', payoutReady: true, payoutAccountRef: `acct_${n}`, online: true, availableUntil: at(120) } });
  await h.db.offer.create({ data: { id: `offer-${n}`, creatorId: `creator-${n}`, title: `Offer ${n}`, mode: 'FORME', priceCents: 6000, currency: 'usd', active: true } });
}

beforeEach(async () => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  vi.mocked(notify).mockClear();
  await seed(h.db);
  Object.assign(creatorRow(1), { online: true, availableUntil: at(120) });
  for (const n of [2, 3, 4]) await addCreator(n);
});

const base = { whereKind: 'MY_LOCATION', placeText: 'Cafe Rio, Main St', agree: true };
const hold = (id: string, cents = 6000, now?: Date) => S.confirmCardHold(`pi_${id}`, cents, now);

async function askNow(n: number, groupId?: string, extra: Record<string, unknown> = {}, confirm = true) {
  const r = await S.requestBooking(CLIENT, { ...base, kind: 'NOW', offerId: `offer-${n}`, groupId, ...extra } as any);
  if (confirm && r.cardCents > 0) await hold(r.booking.id, r.cardCents);
  return r.booking as any;
}
async function askThree() {
  const a = await askNow(1);
  const b = await askNow(2, a.groupId);
  const c = await askNow(3, a.groupId);
  return [a, b, c];
}
const schedule = (startsAt: Date, n = 1) => S.requestBooking(CLIENT, { ...base, offerId: `offer-${n}`, startsAt: startsAt.toISOString() } as any);
const acceptNow = (n: number, id: string, arrivalMinutes: unknown = 25, now = new Date()) => S.accept(user(n), id, now, { arrivalMinutes });

describe('windows', () => {
  const R: TWindowRules = { now: 20, under6h: 30, from6to24h: 120, from1to3d: 360, over3d: 720, closeBeforeStart: 30, minLead: 60 };
  const now = new Date('2026-12-15T10:00:00Z');
  const H = 60;

  it.each([
    [60, 30],
    [6 * H - 1 / 60, 30],
    [6 * H, 120],
    [24 * H, 120],
    [24 * H + 1 / 60, 360],
    [72 * H, 360],
    [72 * H + 1 / 60, 720],
    [30 * 24 * H, 720],
  ])('start in %s minutes gives %s minutes', (lead, minutes) => {
    const w = windowFor('SCHEDULED', at(lead, now), now, R);
    expect(w).toEqual({ tooSoon: false, minutes, expiresAt: at(minutes, now) });
  });

  it('never stays open later than 30 minutes before the start', () => {
    const w = windowFor('SCHEDULED', at(70, now), now, { ...R, under6h: 60 });
    expect(w).toEqual({ tooSoon: false, minutes: 40, expiresAt: at(40, now) });
  });

  it('a start under 1 hour away is too soon; exactly 1 hour is fine', () => {
    expect(windowFor('SCHEDULED', at(59.9, now), now, R)).toEqual({ tooSoon: true, minutes: null, expiresAt: null });
    expect(windowFor('SCHEDULED', at(-5, now), now, R).tooSoon).toBe(true);
    expect(windowFor('SCHEDULED', at(60, now), now, R).tooSoon).toBe(false);
  });

  it('NOW uses its own window only', () => {
    expect(windowFor('NOW', null, now, R)).toEqual({ tooSoon: false, minutes: 20, expiresAt: at(20, now) });
  });

  it('quote has the contract fields and follows edited rules', async () => {
    expect(await quoteWindow('NOW', null, now)).toEqual({ kind: 'NOW', minutes: 20, expiresAt: at(20, now), minLeadMinutes: 60, tooSoon: false, askMax: 3, suggestAfterMinutes: 8 });
    await h.db.businessRule.create({ data: { key: 'REQUEST_WINDOW_NOW_MIN', value: 10 } });
    clearBusinessRuleCache();
    expect((await quoteWindow('NOW', null, now)).minutes).toBe(10);
    expect(await quoteWindow('SCHEDULED', at(5, now), now)).toMatchObject({ tooSoon: true, minutes: null, expiresAt: null });
  });

  it('request body and query validation', () => {
    const offerId = '7f1f8f4e-0f43-4a53-9a5e-0d2d6f3d9b11';
    const ok = (body: object) => BookingValidation.request.safeParse({ body: { offerId, whereKind: 'VIDEO_CALL', agree: true, ...body } }).success;
    expect(ok({ kind: 'NOW' })).toBe(true);
    expect(ok({ kind: 'NOW', groupId: offerId })).toBe(true);
    expect(ok({})).toBe(false); // SCHEDULED by default: needs startsAt
    expect(ok({ startsAt: now.toISOString() })).toBe(true);
    expect(ok({ startsAt: now.toISOString(), groupId: offerId })).toBe(false);
    expect(windowQuery.safeParse({ kind: 'SCHEDULED' }).success).toBe(false);
    expect(windowQuery.safeParse({ kind: 'NOW' }).success).toBe(true);
  });

  it('time left in words', () => {
    expect([20, 30, 120, 359.5, 720].map((m) => fmtTimeLeft(m * MIN))).toEqual(['20 minutes', '30 minutes', '2 hours', '6 hours', '12 hours']);
  });
});

describe('sending a request', () => {
  it('stores the same deadline as the quote and refuses a start under 1 hour', async () => {
    const start = at(120);
    const { booking } = await schedule(start);
    expect(Math.abs(row(booking.id).expiresAt.getTime() - at(30).getTime())).toBeLessThan(2000);
    expect(booking).toMatchObject({ kind: 'SCHEDULED', groupId: null });
    h.db.booking.rows.length = 0;
    await expect(schedule(at(59))).rejects.toMatchObject({ statusCode: 400, message: 'Please choose a time at least 1 hour from now' });
    expect(h.db.booking.rows).toHaveLength(0);
  });

  it('an offline creator cannot be asked for now, but can be scheduled', async () => {
    const message = 'This creator is offline. Choose someone available now, or schedule a time';
    for (const state of [{ online: false, availableUntil: null }, { online: true, availableUntil: at(-1) }, { online: true, availableUntil: null }]) {
      Object.assign(creatorRow(1), state);
      await expect(askNow(1)).rejects.toMatchObject({ statusCode: 409, message });
    }
    expect(calls('createPaymentIntent')).toHaveLength(0);
    await expect(schedule(at(300))).resolves.toBeTruthy();
  });

  it('the clock of a Now request restarts when the hold is confirmed; a scheduled one keeps its deadline', async () => {
    const a = await askNow(1, undefined, {}, false);
    const later = at(5);
    expect(told(user(1), 'booking.requested')).toHaveLength(0);
    await hold(a.id, 6000, later);
    expect(row(a.id)).toMatchObject({ expiresAt: at(20, later), requestedAt: later });
    // A replay does not move it again.
    await hold(a.id, 6000, at(9));
    expect(row(a.id).expiresAt).toEqual(at(20, later));
    h.db.booking.rows.length = 0;
    const s = (await schedule(at(600))).booking;
    const before = row(s.id).expiresAt;
    await hold(s.id, 6000, later);
    expect(row(s.id).expiresAt).toEqual(before);
  });

  it('Now push: loud, high priority, gone at the deadline, names the minutes; scheduled names its window', async () => {
    const a = await askNow(1);
    const [, , payload, opts] = told(user(1), 'booking.requested')[0];
    expect(payload).toEqual({ bookingId: a.id, kind: 'NOW', expiresAt: row(a.id).expiresAt.toISOString() });
    expect(opts.body).toContain('20 minutes');
    expect(pushDelivery(opts)).toEqual({ sound: 'default', priority: 'high', expiration: Math.floor(row(a.id).expiresAt.getTime() / 1000) });
    h.db.booking.rows.length = 0;
    const s = (await schedule(at(600), 2)).booking;
    await hold(s.id);
    expect(told(user(2), 'booking.requested')[0][3].body).toContain('2 hours');
    expect(pushDelivery({ title: '', body: '' })).toEqual({});
  });
});

describe('asking more than one creator', () => {
  it('up to 3 at once; the 4th is refused and no card is touched for it', async () => {
    const [a] = await askThree();
    const before = calls('createPaymentIntent').length;
    await expect(askNow(4, a.groupId)).rejects.toMatchObject({ statusCode: 409, message: 'You can ask up to 3 creators at once' });
    expect(calls('createPaymentIntent')).toHaveLength(before);
  });

  it('two asks at the same moment cannot pass the limit together', async () => {
    const a = await askNow(1);
    await askNow(2, a.groupId);
    const res = await Promise.allSettled([askNow(3, a.groupId), askNow(4, a.groupId)]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(h.db.booking.rows.filter((b: any) => b.status === 'REQUESTED')).toHaveLength(3);
    // The refused one left no open payment intent.
    expect(calls('cancel')).toHaveLength(1);
  });

  it('two first requests at the same moment: only one is kept', async () => {
    const res = await Promise.allSettled([askNow(1), askNow(2)]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(h.db.booking.rows).toHaveLength(1);
    expect(h.db.bookingGroup.rows).toHaveLength(1);
  });

  it('same creator twice, another active booking, and someone else\'s group are refused', async () => {
    const a = await askNow(1);
    await expect(askNow(1, a.groupId)).rejects.toMatchObject({ statusCode: 409, message: 'You already asked this creator' });
    await expect(askNow(2)).rejects.toMatchObject({ statusCode: 409, message: 'You already have an active booking' });
    await expect(schedule(at(600), 2)).rejects.toMatchObject({ statusCode: 409 });
    group().clientId = 'other';
    await expect(askNow(2, a.groupId)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('a place frees up when one creator declines', async () => {
    const [a, b] = await askThree();
    await S.decline(user(2), b.id);
    await expect(askNow(4, a.groupId)).resolves.toBeTruthy();
  });

  it('client view has the group; the creator only sees the kind', async () => {
    const a = await askNow(1);
    const b = await askNow(2, a.groupId);
    const v: any = await S.getBooking(CLIENT, a.id);
    expect(v).toMatchObject({ kind: 'NOW', groupId: a.groupId, canAskAnother: true, requestedAt: row(a.id).requestedAt });
    expect(v.suggestAnotherAt).toEqual(at(8, row(b.id).requestedAt));
    expect(v.group).toEqual([
      expect.objectContaining({ id: a.id, status: 'REQUESTED', priceCents: 6000, expiresAt: row(a.id).expiresAt, counterpart: expect.any(Object) }),
      expect.objectContaining({ id: b.id, offerTitle: 'Offer 2', counterpart: expect.objectContaining({ displayName: 'C2' }) }),
    ]);
    expect(v).not.toHaveProperty('acceptClaimedAt');
    const c: any = await S.getBooking(user(1), a.id);
    expect(c.kind).toBe('NOW');
    expect(c).not.toHaveProperty('group');
    expect(c).not.toHaveProperty('groupId');
  });

  it('scheduled booking: empty group', async () => {
    const { booking } = await schedule(at(600));
    expect(await S.getBooking(CLIENT, booking.id)).toMatchObject({ group: [], canAskAnother: false, suggestAnotherAt: null });
  });
});

describe('accept', () => {
  it('needs a whole arrival time from 5 to 180 for NOW; start = accept time + arrival', async () => {
    const a = await askNow(1);
    for (const bad of [undefined, 4, 181, 10.5, '20']) {
      await expect(S.accept(user(1), a.id, new Date(), { arrivalMinutes: bad })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(calls('capture')).toHaveLength(0);
    const now = new Date();
    await acceptNow(1, a.id, 25, now);
    const { acceptedAt } = row(a.id);
    expect(acceptedAt.getTime() - now.getTime()).toBeLessThan(1000);
    expect(row(a.id)).toMatchObject({ status: 'ACCEPTED', startsAt: at(25, acceptedAt), arrivalMinutes: 25, acceptClaimedAt: null });
  });

  it('arrival is ignored for SCHEDULED', async () => {
    const start = at(600);
    const { booking } = await schedule(start);
    await hold(booking.id);
    await S.accept(user(1), booking.id, new Date(), { arrivalMinutes: 999 });
    expect(row(booking.id)).toMatchObject({ status: 'ACCEPTED', startsAt: start, arrivalMinutes: null });
  });

  it('winner takes all: other requests are TAKEN, holds voided, credit back, creators told, nobody refunded', async () => {
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 1000, reason: 'gift' } });
    const a = await askNow(1);
    const b = await askNow(2, a.groupId, { useCredit: true });
    const c = await askNow(3, a.groupId, {}, false); // hold never confirmed
    expect(await creditBalance(h.db, CLIENT)).toBe(0);
    await acceptNow(1, a.id);

    expect([a, b, c].map((x) => row(x.id).status)).toEqual(['ACCEPTED', 'TAKEN', 'TAKEN']);
    expect(calls('capture').map((x) => x.args.id)).toEqual([`pi_${a.id}`]);
    expect(calls('cancel').map((x) => x.args.id)).toEqual([`pi_${b.id}`, `pi_${c.id}`]);
    expect(calls('refund')).toHaveLength(0);
    expect(await creditBalance(h.db, CLIENT)).toBe(1000);
    expect(bookingBalance(h.db.ledgerEntry.rows.filter((e: any) => e.bookingId === b.id)).balanced).toBe(true);
    expect(told(user(2), 'booking.taken')).toHaveLength(1);
    expect(told(user(3), 'booking.taken')).toHaveLength(0); // never knew about it
    expect(group()).toMatchObject({ wonBookingId: a.id, closedAt: expect.any(Date) });
    expect(creatorRow(2)).toMatchObject({ cancelCount: 0, nowIgnoredCount: 0, online: true });
    await expect(acceptNow(2, b.id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(askNow(4, a.groupId)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('two creators accept at the same moment: one capture only', async () => {
    const [a, b, c] = await askThree();
    const res = await Promise.allSettled([acceptNow(1, a.id), acceptNow(2, b.id), acceptNow(3, c.id)]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(calls('capture')).toHaveLength(1);
    expect(calls('refund')).toHaveLength(0);
    expect(h.db.booking.rows.map((x: any) => x.status).sort()).toEqual(['ACCEPTED', 'TAKEN', 'TAKEN']);
  });

  it('a second creator is stopped while the first capture is still running', async () => {
    const [a, b] = await askThree();
    let finish!: () => void;
    const real = provider.capture;
    provider.capture = async (id, key) => {
      await real(id, key);
      await new Promise<void>((r) => (finish = r));
    };
    const first = acceptNow(1, a.id);
    await vi.waitFor(() => expect(calls('capture')).toHaveLength(1));
    await expect(acceptNow(2, b.id)).rejects.toMatchObject({ statusCode: 409 });
    // Neither the client nor the expiry job can close a request that is being captured.
    await expect(S.cancelByClient(CLIENT, a.id)).rejects.toMatchObject({ statusCode: 409 });
    row(a.id).expiresAt = at(-1);
    await expect(S.expireBooking(a.id)).rejects.toMatchObject({ statusCode: 409 });
    finish();
    await first;
    expect(calls('capture')).toHaveLength(1);
    expect(row(a.id).status).toBe('ACCEPTED');
  });

  it('a failed capture frees the group, so another creator can win', async () => {
    const [a, b] = await askThree();
    provider.failCapture = true;
    await expect(acceptNow(1, a.id)).rejects.toMatchObject({ statusCode: 402 });
    expect(group()).toMatchObject({ claimedBookingId: null, claimedAt: null, wonBookingId: null });
    expect(row(a.id)).toMatchObject({ status: 'REQUESTED', acceptClaimedAt: null });
    provider.failCapture = false;
    await acceptNow(2, b.id);
    expect(row(b.id).status).toBe('ACCEPTED');
    expect(row(a.id).status).toBe('TAKEN');
  });

  it('capture went through but the answer was lost: still accepted', async () => {
    const a = await askNow(1);
    provider.failCapture = true;
    provider.piStatus = 'succeeded';
    await acceptNow(1, a.id);
    expect(row(a.id).status).toBe('ACCEPTED');
    expect(calls('refund')).toHaveLength(0);
  });

  it('unknown capture result: claim kept, then finished by the job when captured', async () => {
    const [a, b] = await askThree();
    provider.failCapture = true;
    provider.failStatus = true;
    await expect(acceptNow(1, a.id, 30)).rejects.toMatchObject({ statusCode: 503 });
    const claimedAt = row(a.id).acceptClaimedAt;
    await expect(acceptNow(2, b.id)).rejects.toMatchObject({ statusCode: 409 });
    provider.failStatus = false;
    provider.piStatus = 'succeeded';
    expect(await runAcceptRecovery(at(1))).toBe(0); // may still be running
    expect(await runAcceptRecovery(at(3))).toBe(1);
    expect(row(a.id)).toMatchObject({ status: 'ACCEPTED', startsAt: at(30, claimedAt) });
    expect(row(b.id).status).toBe('TAKEN');
  });

  it('a stale claim after a crash does not block the group, and never leads to two charges', async () => {
    const [a, b] = await askThree();
    const crashed = at(-5);
    Object.assign(row(a.id), { acceptClaimedAt: crashed, arrivalMinutes: 20 });
    Object.assign(group(), { claimedBookingId: a.id, claimedAt: crashed });
    // The hold is dead and nothing was captured: the next creator can accept.
    provider.failCapture = true;
    provider.piStatus = 'canceled';
    const real = provider.capture;
    provider.capture = async (id, key) => {
      provider.failCapture = id === `pi_${a.id}`;
      await real(id, key);
    };
    await acceptNow(2, b.id);
    expect(row(b.id).status).toBe('ACCEPTED');
    expect(row(a.id).status).toBe('TAKEN');
    expect(calls('capture').map((c) => c.args.id)).toEqual([`pi_${a.id}`, `pi_${b.id}`]);
  });

  it('a stale claim whose card was captured wins over the next creator', async () => {
    const [a, b] = await askThree();
    const crashed = at(-5);
    Object.assign(row(a.id), { acceptClaimedAt: crashed, arrivalMinutes: 20 });
    Object.assign(group(), { claimedBookingId: a.id, claimedAt: crashed });
    provider.piStatus = 'succeeded';
    await expect(acceptNow(2, b.id)).rejects.toMatchObject({ statusCode: 409, message: 'Another creator accepted this request first' });
    expect(row(a.id).status).toBe('ACCEPTED');
    expect(calls('capture').map((c) => c.args.id)).toEqual([`pi_${a.id}`]);
  });

  it.each(['StripeConnectionError', 'StripeIdempotencyError', 'StripeRateLimitError', 'StripeAPIError'])(
    '%s on capture with the hold still open: claim kept, late capture lands, one charge only',
    async (type) => {
      const [a, b] = await askThree();
      provider.failCapture = true;
      provider.captureError = type;
      provider.piStatus = 'requires_capture';
      await expect(acceptNow(1, a.id)).rejects.toMatchObject({ statusCode: 503 });
      const key = calls('capture')[0].args.key;
      expect(group().claimedBookingId).toBe(a.id);
      provider.failCapture = false;
      await expect(acceptNow(2, b.id)).rejects.toMatchObject({ statusCode: 409 });
      // Stale now, Stripe still busy with the first call: nobody else gets in.
      provider.failCapture = true;
      await expect(acceptNow(2, b.id, 25, at(3))).rejects.toMatchObject({ statusCode: 409 });
      expect(group().claimedBookingId).toBe(a.id);
      // The first capture landed; recovery asks with the same key and finishes the accept.
      provider.failCapture = false;
      await expect(acceptNow(2, b.id, 25, at(4))).rejects.toMatchObject({ statusCode: 409, message: 'Another creator accepted this request first' });
      expect(row(a.id).status).toBe('ACCEPTED');
      expect(row(b.id).status).toBe('TAKEN');
      expect(calls('capture').every((c) => c.args.id === `pi_${a.id}` && c.args.key === key)).toBe(true);
      expect(h.db.ledgerEntry.rows.filter((e: any) => e.kind === 'CHARGE')).toHaveLength(1);
    },
  );

  it.each(['StripeCardError', 'StripeInvalidRequestError'])('%s is definite: the group is free at once', async (type) => {
    const [a, b] = await askThree();
    provider.failCapture = true;
    provider.captureError = type;
    provider.piStatus = 'requires_capture';
    await expect(acceptNow(1, a.id)).rejects.toMatchObject({ statusCode: 402 });
    expect(group().claimedBookingId).toBeNull();
    provider.failCapture = false;
    await acceptNow(2, b.id);
    expect(row(b.id).status).toBe('ACCEPTED');
  });

  it('an accept nobody finished for long is cancelled, not charged, and the group goes on', async () => {
    const [a, b] = await askThree();
    const old = at(-16);
    Object.assign(row(a.id), { acceptClaimedAt: old, arrivalMinutes: 20 });
    Object.assign(group(), { claimedBookingId: a.id, claimedAt: old });
    provider.piStatus = 'requires_capture';
    provider.failCancel = true;
    expect(await runAcceptRecovery()).toBe(0); // not cancelled: the claim must stay
    expect(group().claimedBookingId).toBe(a.id);
    provider.failCancel = false;
    expect(await runAcceptRecovery()).toBe(1);
    expect(row(a.id)).toMatchObject({ status: 'EXPIRED', voidPending: false });
    expect(calls('capture')).toHaveLength(0);
    expect(creatorRow(1).nowIgnoredCount).toBe(0);
    await acceptNow(2, b.id);
    expect(row(b.id).status).toBe('ACCEPTED');
  });

  it('slow steps before the claim do not make it stale: the claim time is fresh', async () => {
    const a = await askNow(1);
    const t0 = Date.now();
    const real = h.db.user.findUnique;
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    try {
      h.db.user.findUnique = async (q: any) => {
        vi.setSystemTime(t0 + 3 * MIN); // the ID check took 3 minutes
        return real(q);
      };
      await acceptNow(1, a.id, 25, new Date(t0));
    } finally {
      vi.useRealTimers();
      h.db.user.findUnique = real;
    }
    const claimed = t0 + 3 * MIN;
    expect(row(a.id).acceptedAt.getTime()).toBe(claimed);
    expect(calls('capture')[0].args.key).toBe(`${a.id}:capture:${claimed}`);
  });

  it('last resort: captured although the request got closed, the money goes back once', async () => {
    const { booking } = await schedule(at(600));
    await hold(booking.id);
    const real = provider.capture;
    provider.capture = async (id, key) => {
      await real(id, key);
      Object.assign(row(booking.id), { status: 'EXPIRED', acceptClaimedAt: null });
    };
    await expect(S.accept(user(1), booking.id)).rejects.toMatchObject({ statusCode: 409 });
    expect(calls('refund').map((c) => c.args)).toEqual([{ paymentIntentId: `pi_${booking.id}`, amountCents: 6000, idempotencyKey: `${booking.id}:settle:refund` }]);
    expect(row(booking.id).voidPending).toBe(false);
    expect(await runVoidRetries()).toBe(0);
  });

  it('a hold confirmed after the win is closed and voided', async () => {
    const a = await askNow(1);
    const b = await askNow(2, a.groupId, {}, false);
    const real = provider.cancel;
    await acceptNow(1, a.id);
    expect(row(b.id).status).toBe('TAKEN');
    // Late webhook for a closed request: the hold is released again.
    provider.calls.length = 0;
    expect(await hold(b.id)).toBe(false);
    expect(calls('cancel').map((c) => c.args.id)).toEqual([`pi_${b.id}`]);
    // The close step had failed: the webhook closes it.
    Object.assign(row(b.id), { status: 'REQUESTED' });
    provider.cancel = real;
    expect(await hold(b.id)).toBe(true);
    expect(row(b.id).status).toBe('TAKEN');
    expect(told(user(2), 'booking.requested')).toHaveLength(0);
  });

  it('the job closes requests a won group left open', async () => {
    const [a, b] = await askThree();
    await acceptNow(1, a.id);
    Object.assign(row(b.id), { status: 'REQUESTED' });
    group().closedAt = null;
    expect(await runTakenCleanup()).toBe(1);
    expect(await runTakenCleanup()).toBe(0);
    expect(row(b.id).status).toBe('TAKEN');
  });
});

describe('a request whose hold was never confirmed', () => {
  it.each(['TAKEN', 'EXPIRED', 'CANCELLED_BY_CLIENT'])('%s: hidden from the creator in detail, list and stats', async (status) => {
    h.db.profileView = { count: async () => 0 };
    h.db.booking.aggregate = async () => ({ _sum: { creatorCents: 0 } });
    for (const key of ['TRUSTED_MIN_BOOKINGS', 'TRUSTED_MIN_CLIENTS', 'TRUSTED_MIN_RATING', 'TRUSTED_MAX_CANCEL_RATE', 'TRUSTED_REQUIRES_VERIFIED']) {
      await h.db.businessRule.create({ data: { key, value: 1 } });
    }
    clearBusinessRuleCache();
    const first = await askNow(1);
    const b = await askNow(2, first.groupId, {}, false);
    if (status === 'TAKEN') await acceptNow(1, first.id);
    if (status === 'EXPIRED') await runExpiry(at(21));
    if (status === 'CANCELLED_BY_CLIENT') await S.cancelByClient(CLIENT, b.id);
    expect(row(b.id).status).toBe(status);
    await expect(S.getBooking(user(2), b.id)).rejects.toMatchObject({ statusCode: 404 });
    expect(await S.listBookings(user(2), 'creator')).toEqual({ data: [], total: 0 });
    expect(await getCreatorStats(user(2))).toMatchObject({ requests: { last7Days: 0, last30Days: 0 }, acceptRate: null });
    // The client still has it, and the creator who did see a request still does.
    expect((await S.getBooking(CLIENT, b.id)).id).toBe(b.id);
    expect((await S.listBookings(user(1), 'creator')).total).toBe(1);
    expect((await getCreatorStats(user(1))).requests.last7Days).toBe(1);
  });
});

describe('expiry and hold release', () => {
  it('voids the hold, never calls refund, says not charged', async () => {
    const a = await askNow(1);
    expect(await runExpiry(at(19))).toBe(0);
    expect(await runExpiry(at(21))).toBe(1);
    expect(row(a.id)).toMatchObject({ status: 'EXPIRED', voidPending: false });
    expect(row(a.id).cancelTier).toBeUndefined();
    expect(calls('cancel')).toHaveLength(1);
    expect(calls('refund')).toHaveLength(0);
    expect(creatorRow(1)).toMatchObject({ cancelCount: 0 });
    const text = told(CLIENT, 'booking.expired')[0][3].body;
    expect(text).toContain('You were not charged.');
    expect(text).not.toMatch(/refund/i);
  });

  it('cardCents in every client view; credit-only requests never mention a card hold', async () => {
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: 7000, reason: 'gift' } });
    const a = await askNow(1, undefined, { useCredit: true }); // all credit
    const b = await askNow(2, a.groupId, { useCredit: true }); // 1000 credit left
    expect([a.cardCents, b.cardCents]).toEqual([0, 5000]);
    const v: any = await S.getBooking(CLIENT, b.id);
    expect(v.cardCents).toBe(5000);
    expect(v.group.map((g: any) => g.cardCents)).toEqual([0, 5000]);
    const list: any[] = (await S.listBookings(CLIENT, 'client')).data;
    expect(Object.fromEntries(list.map((x) => [x.id, x.cardCents]))).toEqual({ [a.id]: 0, [b.id]: 5000 });
    expect(await S.getBooking(user(1), a.id)).not.toHaveProperty('cardCents');

    await S.decline(user(1), a.id);
    expect(told(CLIENT, 'booking.declined')[0][3].body).toBe('The creator could not take this booking. Your credit is back.');
    await runExpiry(at(21));
    expect(told(CLIENT, 'booking.expired')[0][3].body).toBe('No answer in time. The hold was released. You were not charged.');
    const c = await askNow(1, undefined, { useCredit: true });
    expect(c.cardCents).toBe(0);
    await runExpiry(at(21));
    expect(told(CLIENT, 'booking.expired')[1][3].body).toBe('No answer in time. Your credit is back.');
  });

  it('a failed void is kept and retried with a new key', async () => {
    const a = await askNow(1);
    provider.failCancel = true;
    await S.decline(user(1), a.id);
    expect(row(a.id)).toMatchObject({ status: 'DECLINED', voidPending: true });
    expect(await runVoidRetries(at(1))).toBe(0);
    provider.failCancel = false;
    expect(await runVoidRetries(at(2))).toBe(1);
    expect(await runVoidRetries(at(3))).toBe(0);
    expect(row(a.id).voidPending).toBe(false);
    expect(new Set(calls('cancel').map((c) => c.args.key)).size).toBe(3);
  });

  it('an intent that is already cancelled counts as released', async () => {
    const a = await askNow(1);
    provider.failCancel = true;
    provider.piStatus = 'canceled';
    await S.decline(user(1), a.id);
    expect(row(a.id).voidPending).toBe(false);
  });
});

describe('"Available now" switch', () => {
  it('turning it on sets the end time and clears the reason; off clears both', async () => {
    Object.assign(creatorRow(1), { online: false, availableUntil: null, onlineOffReason: 'IGNORED', nowIgnoredCount: 2 });
    const now = new Date();
    await CreatorProfileService.setOnline(user(1), true, now);
    expect(creatorRow(1)).toMatchObject({ online: true, availableUntil: at(480, now), onlineOffReason: null, nowIgnoredCount: 0 });
    await CreatorProfileService.setOnline(user(1), false, now);
    expect(creatorRow(1)).toMatchObject({ online: false, availableUntil: null, onlineOffReason: null });
  });

  it('turns off by time, and old rows with no end time are turned off too', async () => {
    creatorRow(1).availableUntil = at(-1);
    creatorRow(2).availableUntil = null;
    expect(isAvailableNow(creatorRow(1))).toBe(false);
    expect(isAvailableNow(creatorRow(2))).toBe(false);
    expect(await runAvailableNowOff()).toBe(2);
    expect(await runAvailableNowOff()).toBe(0);
    expect(creatorRow(1)).toMatchObject({ online: false, onlineOffReason: 'EXPIRED' });
    expect(creatorRow(2)).toMatchObject({ online: false, onlineOffReason: 'EXPIRED' });
    expect(creatorRow(3).online).toBe(true);
    expect(told(user(1), 'creator.available_off')[0][2]).toEqual({ reason: 'EXPIRED' });
  });

  it('pauses for a Now job and keeps its end time', async () => {
    const until = creatorRow(1).availableUntil;
    const a = await askNow(1);
    await acceptNow(1, a.id);
    expect(creatorRow(1)).toMatchObject({ online: false, availableUntil: until, onlineOffReason: 'BOOKED' });
    expect(told(user(1), 'creator.available_off')[0][2]).toEqual({ reason: 'BOOKED' });
    await expect(askNow(1)).rejects.toThrow();
  });

  it('a booking for later does not take the creator off', async () => {
    const until = creatorRow(1).availableUntil;
    const s = (await schedule(at(21 * 24 * 60))).booking;
    await hold(s.id);
    await S.accept(user(1), s.id);
    expect(row(s.id).status).toBe('ACCEPTED');
    expect(creatorRow(1)).toMatchObject({ online: true, availableUntil: until, onlineOffReason: null });
    expect(told(user(1), 'creator.available_off')).toHaveLength(0);
  });

  it('comes back when the session is over, not before, and only once', async () => {
    creatorRow(1).availableUntil = at(480);
    const a = await askNow(1);
    await acceptNow(1, a.id);
    expect(await runAvailableNowResume()).toBe(0);
    Object.assign(row(a.id), { status: 'STARTED', startsAt: at(0), startedAt: at(0), durationMin: 30 });
    expect(await runAvailableNowResume(at(29))).toBe(0);
    expect(await runAvailableNowResume(at(31))).toBe(1);
    expect(await runAvailableNowResume(at(31))).toBe(0);
    expect(creatorRow(1)).toMatchObject({ online: true, onlineOffReason: null });
    expect(told(user(1), 'creator.available_on')).toHaveLength(1);
  });

  it('comes back after a delivery or a cancelled job', async () => {
    const a = await askNow(1);
    await acceptNow(1, a.id);
    await S.cancelByCreator(user(1), a.id);
    expect(await runAvailableNowResume()).toBe(1);
    const b = await askNow(1);
    await acceptNow(1, b.id);
    row(b.id).status = 'DELIVERED';
    expect(await runAvailableNowResume()).toBe(1);
  });

  it('"Stay off" can be undone during the job: it waits and comes on after it', async () => {
    const a = await askNow(1);
    await acceptNow(1, a.id);
    await CreatorProfileService.setOnline(user(1), false);
    expect(creatorRow(1)).toMatchObject({ online: false, onlineOffReason: null, availableUntil: null });
    await CreatorProfileService.setOnline(user(1), true);
    expect(creatorRow(1)).toMatchObject({ online: false, onlineOffReason: 'BOOKED' });
    expect(creatorRow(1).availableUntil.getTime()).toBeGreaterThan(Date.now());
    expect(await runAvailableNowResume()).toBe(0);
    row(a.id).status = 'DELIVERED';
    expect(await runAvailableNowResume()).toBe(1);
    expect(creatorRow(1)).toMatchObject({ online: true, onlineOffReason: null });
  });

  it('stays off when the time is over, when switched off by hand, or when not live any more', async () => {
    for (const n of [1, 2, 3]) Object.assign(creatorRow(n), { online: false, onlineOffReason: 'BOOKED', availableUntil: at(60) });
    creatorRow(1).availableUntil = at(-1);
    await CreatorProfileService.setOnline(user(2), false);
    creatorRow(3).status = 'SUSPENDED';
    expect(await runAvailableNowResume()).toBe(0);
    expect([1, 2, 3].map((n) => creatorRow(n).online)).toEqual([false, false, false]);
  });

  it('never two Now jobs at once: no second accept, switching on waits, and a missed request is not counted', async () => {
    const other = 'client-2';
    await h.db.user.create({ data: { id: other, email: 'c2@x.io', stripeCustomerId: 'cus_2' } });
    const a = await askNow(1);
    const second = (await S.requestBooking(other, { ...base, kind: 'NOW', offerId: 'offer-1' } as any)).booking as any;
    await hold(second.id);
    const results = await Promise.allSettled([acceptNow(1, a.id), acceptNow(1, second.id)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'ON_NOW_JOB' } });
    expect(calls('capture')).toHaveLength(1);
    expect((await CreatorProfileService.setOnline(user(1), true)).online).toBe(false);
    await runExpiry(at(21));
    expect(creatorRow(1).nowIgnoredCount).toBe(0);
  });

  it('turns off after 3 ignored Now requests in a row', async () => {
    for (let i = 1; i <= 3; i++) {
      expect(creatorRow(1).online).toBe(true);
      await askNow(1);
      expect(await runExpiry(at(21))).toBe(1);
    }
    expect(creatorRow(1)).toMatchObject({ online: false, onlineOffReason: 'IGNORED', nowIgnoredCount: 0 });
    expect(told(user(1), 'creator.available_off')).toHaveLength(1);
  });

  it('a decline resets the count; scheduled, unseen and taken requests never count', async () => {
    await askNow(1);
    await runExpiry(at(21));
    expect(creatorRow(1).nowIgnoredCount).toBe(1);
    const b = await askNow(1);
    await S.decline(user(1), b.id);
    expect(creatorRow(1).nowIgnoredCount).toBe(0);
    await askNow(1, undefined, {}, false);
    await runExpiry(at(21));
    expect(creatorRow(1).nowIgnoredCount).toBe(0);
    const s = (await schedule(at(600))).booking;
    await hold(s.id);
    await runExpiry(at(130));
    expect(row(s.id).status).toBe('EXPIRED');
    expect(creatorRow(1).nowIgnoredCount).toBe(0);
  });
});

it('the assistant policy follows the live windows', async () => {
  await h.db.businessRule.create({ data: { key: 'REQUEST_WINDOW_NOW_MIN', value: 15 } });
  clearBusinessRuleCache();
  const text = await buildPolicyText();
  expect(text).toContain('15 minutes for a "Now" request');
  expect(text).toContain('12 hours for over 3 days');
  expect(text).not.toMatch(/24 hours to accept/);
  expect(text).toContain('Safety, for people who met on Makora');
  expect(text).not.toContain('Studio');
  await h.db.businessRule.create({ data: { key: 'STUDIO_ENABLED', value: true } });
  clearBusinessRuleCache();
  expect(await buildPolicyText()).toContain('manage it in the app under Studio');
});
