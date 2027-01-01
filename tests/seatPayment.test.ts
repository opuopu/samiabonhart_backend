import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, makeProvider, table } from './booking/fakes';

const h = vi.hoisted(() => ({ db: null as any, rules: {} as Record<string, unknown> }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn(async () => true) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn(async () => null) }));
vi.mock('../src/lib/tell', () => ({ tell: vi.fn() }));
vi.mock('../src/lib/businessRules', () => ({
  getBusinessRule: vi.fn(async (k: string) => {
    if (!(k in h.rules)) throw new Error(`BusinessRule "${k}" is not set`);
    return h.rules[k];
  }),
  clearBusinessRuleCache: vi.fn(),
}));

import { runPayouts } from '../src/jobs/bookingJobs';
import { cancelMeetup, cancelRsvp, rsvp } from '../src/modules/Meetup/meetup.service';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';
import { handleStripeEvent } from '../src/modules/Payment/payment.service';
import { expireSeatHolds, memberRefundCents, settleSeats, splitSeat } from '../src/modules/SeatPayment/seatPayment.service';
import { cancelWorkshop, createWorkshop, enrol, leave } from '../src/modules/Workshop/workshop.service';

// The webhook uses the real clock, so test times are relative to it.
const now = new Date();
const inH = (hrs: number) => new Date(now.getTime() + hrs * 3_600_000);
const PRICE = 2000;

let provider: ReturnType<typeof makeProvider>;
let piSeq = 0;

function stripeOn() {
  provider = makeProvider();
  // One intent per call (the shared fake derives the id from the booking id).
  provider.createPaymentIntent = async (args: any) => {
    provider.calls.push({ name: 'createPaymentIntent', args });
    return { id: `pi_${++piSeq}`, clientSecret: `secret_${piSeq}` };
  };
  setPaymentProvider(provider);
}
function stripeOff() {
  setPaymentProvider(null);
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
}

// Prisma's composite key `meetupId_userId` is flattened for the in-memory table.
function rsvpTable() {
  const t = table('meetupRsvp', () => ({ paymentStatus: 'FREE', amountCents: 0, paymentIntentId: null }));
  const flat = (where: any) => (where?.meetupId_userId ? { ...where.meetupId_userId } : where);
  const findUnique = t.findUnique.bind(t);
  t.findUnique = ({ where, ...rest }: any) => findUnique({ where: flat(where), ...rest });
  return t;
}

async function seed() {
  const db = makeDb();
  db.meetup = table('meetup', () => ({ cancelledAt: null }));
  db.meetupRsvp = rsvpTable();
  db.workshop = table('workshop', () => ({ cancelledAt: null }));
  db.workshopEnrolment = table('workshopEnrolment', () => ({ paymentStatus: 'FREE', amountCents: 0, paymentIntentId: null, updatedAt: new Date() }));
  h.db = db;
  await db.user.create({ data: { id: 'host', role: 'CREATOR', idStatus: 'VERIFIED', blueCheck: true } });
  for (const id of ['u1', 'u2', 'u3']) await db.user.create({ data: { id, role: 'CLIENT', idStatus: 'VERIFIED', blueCheck: true } });
  await db.creatorProfile.create({ data: { id: 'cp-host', userId: 'host', payoutReady: true, payoutAccountRef: 'acct_host' } });
  await db.meetup.create({ data: { id: 'm1', hostId: 'host', title: 'Reel jam', approved: true, startsAt: inH(72), capacity: 2, priceCents: PRICE } });
  await db.meetup.create({ data: { id: 'free', hostId: 'host', title: 'Coffee', approved: true, startsAt: inH(72), capacity: 5, priceCents: 0 } });
  return db;
}

const ledger = (key: string) => h.db.ledgerEntry.rows.filter((r: any) => r.idempotencyKey?.startsWith(key));
const kinds = (key: string) => ledger(key).map((r: any) => `${r.kind}:${r.amountCents}`).sort();
const event = (type: string, object: Record<string, unknown>) => ({ id: `evt_${Math.random().toString(36).slice(2)}`, type, data: { object } }) as any;
const holdConfirmed = (pi: string, amount = PRICE) => handleStripeEvent(event('payment_intent.amount_capturable_updated', { id: pi, amount_capturable: amount }));

async function paidSeat(userId: string) {
  const out: any = await rsvp(userId, 'm1', now);
  const pi = h.db.meetupRsvp.rows.find((r: any) => r.userId === userId).paymentIntentId;
  await holdConfirmed(pi);
  return { out, pi };
}

beforeEach(async () => {
  h.rules = {};
  piSeq = 0;
  await seed();
  stripeOn();
});

describe('Stripe not configured', () => {
  beforeEach(stripeOff);

  it('paid RSVP returns 503 and writes nothing', async () => {
    await expect(rsvp('u1', 'm1', now)).rejects.toMatchObject({ statusCode: 503 });
    expect(h.db.meetupRsvp.rows).toHaveLength(0);
    expect(h.db.ledgerEntry.rows).toHaveLength(0);
  });

  it('free meetup and free workshop still work', async () => {
    await expect(rsvp('u1', 'free', now)).resolves.toMatchObject({ going: true, paymentPending: false });
    const w = await createWorkshop('host', { title: 'Edit basics', placeText: 'Studio', startsAt: inH(48), durationMin: 60, seats: 3, priceCents: 0 }, now);
    await expect(enrol('u1', w.id as string, now)).resolves.toMatchObject({ enrolled: true });
    await expect(leave('u1', w.id as string, now)).resolves.toMatchObject({ refundCents: 0 });
    expect(h.db.workshopEnrolment.rows).toHaveLength(0);
  });

  it('paid workshop enrol returns 503 and writes nothing', async () => {
    await h.db.workshop.create({ data: { id: 'w1', hostId: 'host', title: 'Paid', startsAt: inH(48), seats: 3, priceCents: PRICE } });
    await expect(enrol('u1', 'w1', now)).rejects.toMatchObject({ statusCode: 503 });
    expect(h.db.workshopEnrolment.rows).toHaveLength(0);
  });
});

describe('paid meetup seat', () => {
  it('holds a PENDING seat and returns the payment sheet secret', async () => {
    const out: any = await rsvp('u1', 'm1', now);
    expect(out).toMatchObject({ paymentPending: true, clientSecret: 'secret_1', amountCents: PRICE });
    expect(h.db.meetupRsvp.rows[0]).toMatchObject({ paymentStatus: 'PENDING', amountCents: PRICE, paymentIntentId: 'pi_1' });
    expect(provider.calls.find((c) => c.name === 'createPaymentIntent')?.args).toMatchObject({ amountCents: PRICE, currency: 'usd' });
    // Calling again reopens the same intent, no second seat.
    await rsvp('u1', 'm1', now);
    expect(h.db.meetupRsvp.rows).toHaveLength(1);
    expect(provider.calls.filter((c) => c.name === 'createPaymentIntent')).toHaveLength(1);
  });

  it('respects capacity, counting unpaid holds', async () => {
    await rsvp('u1', 'm1', now);
    await rsvp('u2', 'm1', now);
    await expect(rsvp('u3', 'm1', now)).rejects.toThrow('full');
  });

  it('webhook captures, marks PAID and writes one CHARGE line, replay-safe', async () => {
    await rsvp('u1', 'm1', now);
    expect(await holdConfirmed('pi_1')).toBe(true);
    expect(provider.calls.filter((c) => c.name === 'capture')).toHaveLength(1);
    expect(h.db.meetupRsvp.rows[0].paymentStatus).toBe('PAID');
    expect(kinds('meetup:m1:pi_1')).toEqual(['CHARGE:2000']);
    // A second hold event for the same intent changes nothing.
    expect(await holdConfirmed('pi_1')).toBe(false);
    expect(kinds('meetup:m1:pi_1')).toEqual(['CHARGE:2000']);
  });

  it('ignores a hold for the wrong amount', async () => {
    await rsvp('u1', 'm1', now);
    expect(await holdConfirmed('pi_1', 999)).toBe(false);
    expect(provider.calls.some((c) => c.name === 'capture')).toBe(false);
    expect(h.db.meetupRsvp.rows[0].paymentStatus).toBe('PENDING');
  });

  it('canceled intent frees the seat', async () => {
    await rsvp('u1', 'm1', now);
    await handleStripeEvent(event('payment_intent.canceled', { id: 'pi_1' }));
    expect(h.db.meetupRsvp.rows).toHaveLength(0);
  });

  it('member cancelling 24 h+ before start gets a full refund', async () => {
    await paidSeat('u1');
    await expect(cancelRsvp('u1', 'm1', now)).resolves.toMatchObject({ refundCents: PRICE });
    expect(h.db.meetupRsvp.rows[0].paymentStatus).toBe('REFUNDED');
    expect(kinds('meetup:m1:pi_1')).toEqual(['CHARGE:2000', 'REFUND:2000']);
    expect(provider.calls.find((c) => c.name === 'refund')?.args).toMatchObject({ paymentIntentId: 'pi_1', amountCents: PRICE });
    // Seat is free again for someone else.
    await rsvp('u2', 'm1', now);
    await rsvp('u3', 'm1', now);
  });

  it('member cancelling late gets nothing back by default; the host is paid after the start', async () => {
    await paidSeat('u1');
    await expect(cancelRsvp('u1', 'm1', inH(70))).resolves.toMatchObject({ refundCents: 0 });
    expect(provider.calls.some((c) => c.name === 'refund')).toBe(false);
    await expect(rsvp('u1', 'm1', inH(70))).rejects.toThrow('cannot join');
    expect(await settleSeats(inH(73))).toBe(1);
    expect(kinds('meetup:m1:pi_1')).toEqual(['CHARGE:2000', 'PLATFORM_FEE:200', 'TRANSFER:1800']);
  });

  it('late refund share comes from SEAT_LATE_REFUND_RATE', async () => {
    h.rules.SEAT_LATE_REFUND_RATE = 0.5;
    h.rules.SEAT_FULL_REFUND_HOURS = 48;
    expect(await memberRefundCents(2001, inH(50), now)).toBe(2001);
    expect(await memberRefundCents(2001, inH(10), now)).toBe(1000);
  });

  it('a failed Stripe refund puts the seat back to PAID', async () => {
    await paidSeat('u1');
    provider.refund = async () => {
      throw new Error('stripe down');
    };
    await expect(cancelRsvp('u1', 'm1', now)).rejects.toMatchObject({ statusCode: 502 });
    expect(h.db.meetupRsvp.rows[0].paymentStatus).toBe('PAID');
    expect(kinds('meetup:m1:pi_1')).toEqual(['CHARGE:2000']);
  });
});

describe('settlement and payout', () => {
  it('splits MEETUP_FEE_PERCENT to Makora and the rest to the host, once', async () => {
    h.rules.MEETUP_FEE_PERCENT = 15;
    await paidSeat('u1');
    expect(await settleSeats(now)).toBe(0); // not started yet
    expect(await settleSeats(inH(73))).toBe(1);
    expect(await settleSeats(inH(74))).toBe(0);
    expect(kinds('meetup:m1:pi_1')).toEqual(['CHARGE:2000', 'PLATFORM_FEE:300', 'TRANSFER:1700']);
    const t = ledger('meetup:m1:pi_1').find((r: any) => r.kind === 'TRANSFER');
    expect(t).toMatchObject({ userId: 'host', status: 'SCHEDULED', bookingId: null });
  });

  it('payout job sends the host transfer with the meetup as transfer group', async () => {
    await paidSeat('u1');
    await settleSeats(inH(73));
    expect(await runPayouts(inH(73 + 25))).toBe(1);
    expect(provider.calls.find((c) => c.name === 'transfer')?.args).toMatchObject({ destination: 'acct_host', amountCents: 1800, transferGroup: 'meetup:m1' });
  });

  it('a chargeback holds the host transfer', async () => {
    await paidSeat('u1');
    await handleStripeEvent(event('charge.dispute.created', { id: 'dp_1', payment_intent: 'pi_1', amount: PRICE, currency: 'usd' }));
    await settleSeats(inH(73));
    expect(await runPayouts(inH(100))).toBe(0);
    expect(kinds('meetup:m1:pi_1')).toContain('CHARGEBACK:2000');
  });

  it('fee rounding always adds up', () => {
    for (const [cents, pct] of [[2000, 10], [999, 10], [1, 10], [1234, 12.5]]) {
      const s = splitSeat(cents, pct);
      expect(Number.isInteger(s.feeCents) && Number.isInteger(s.hostCents)).toBe(true);
      expect(s.feeCents + s.hostCents).toBe(cents);
    }
  });
});

describe('host or admin cancel', () => {
  it('refunds every paid seat in full, voids unpaid ones and also returns what a late canceller kept', async () => {
    h.db.meetup.rows[0].capacity = 3;
    await paidSeat('u1');
    await paidSeat('u2');
    await cancelRsvp('u2', 'm1', inH(70)); // late: kept 2000
    await rsvp('u3', 'm1', inH(70)); // still unpaid
    const out = await cancelMeetup('host', 'm1', inH(70));
    expect(out).toMatchObject({ cancelled: true, refundCents: 4000 });
    expect(h.db.meetup.rows[0]).toMatchObject({ capacity: 3, approved: true, cancelledAt: inH(70) });
    expect(kinds('meetup:m1:pi_1')).toEqual(['CHARGE:2000', 'REFUND:2000']);
    expect(kinds('meetup:m1:pi_2')).toEqual(['CHARGE:2000', 'REFUND:2000']);
    expect(h.db.meetupRsvp.rows.find((r: any) => r.userId === 'u3')).toBeUndefined();
    expect(provider.calls.some((c) => c.name === 'cancel' && c.args.id === 'pi_3')).toBe(true);
    // Running it again refunds nothing twice; nothing settles to the host.
    await cancelMeetup(null, 'm1', inH(71));
    expect(provider.calls.filter((c) => c.name === 'refund')).toHaveLength(2);
    expect(await settleSeats(inH(80))).toBe(0);
  });

  it('only the host (or admin) can cancel', async () => {
    await expect(cancelMeetup('u1', 'm1', now)).rejects.toThrow('not found');
  });

  it('cancel with paid seats needs Stripe and changes nothing without it', async () => {
    await paidSeat('u1');
    stripeOff();
    await expect(cancelMeetup('host', 'm1', now)).rejects.toMatchObject({ statusCode: 503 });
    expect(h.db.meetup.rows[0].capacity).toBe(2);
  });
});

describe('paid workshop', () => {
  beforeEach(async () => {
    await h.db.workshop.create({ data: { id: 'w1', hostId: 'host', title: 'Lighting', startsAt: inH(48), seats: 1, priceCents: PRICE } });
  });

  it('enrol, pay through the webhook, seats run out, leave early for a full refund', async () => {
    await expect(enrol('u1', 'w1', now)).resolves.toMatchObject({ paymentPending: true, clientSecret: 'secret_1' });
    await expect(enrol('u2', 'w1', now)).rejects.toThrow('full');
    await holdConfirmed('pi_1');
    expect(h.db.workshopEnrolment.rows[0].paymentStatus).toBe('PAID');
    await expect(leave('u1', 'w1', now)).resolves.toMatchObject({ refundCents: PRICE });
    expect(kinds('workshop:w1:pi_1')).toEqual(['CHARGE:2000', 'REFUND:2000']);
  });

  it('settles with WORKSHOP_FEE_PERCENT', async () => {
    h.rules.WORKSHOP_FEE_PERCENT = 20;
    await enrol('u1', 'w1', now);
    await holdConfirmed('pi_1');
    await settleSeats(inH(49));
    expect(kinds('workshop:w1:pi_1')).toEqual(['CHARGE:2000', 'PLATFORM_FEE:400', 'TRANSFER:1600']);
  });

  it('host cancel refunds and closes the workshop', async () => {
    await enrol('u1', 'w1', now);
    await holdConfirmed('pi_1');
    await expect(cancelWorkshop('host', 'w1', now)).resolves.toMatchObject({ refundCents: PRICE });
    expect(h.db.workshop.rows[0].cancelledAt).toEqual(now);
    expect(h.db.workshop.rows[0].seats).toBeGreaterThan(0); // real seat count is kept
    await expect(enrol('u2', 'w1', now)).rejects.toThrow('not found');
  });

  it('only verified creators host; paid price has a floor', async () => {
    const input = { title: 'T', placeText: 'Studio', startsAt: inH(48), durationMin: 60, seats: 3, priceCents: 10 };
    await expect(createWorkshop('u1', { ...input, title: 'Edit' }, now)).rejects.toThrow('verified creators');
    await expect(createWorkshop('host', { ...input, title: 'Edit' }, now)).rejects.toThrow('at least');
  });
});

describe('unpaid hold expiry', () => {
  it('releases seats left unpaid past SEAT_HOLD_MINUTES and cancels the intent', async () => {
    const realNow = new Date();
    h.db.meetup.rows[0].startsAt = new Date(realNow.getTime() + 72 * 3_600_000);
    await rsvp('u1', 'm1', realNow);
    expect(await expireSeatHolds(new Date(realNow.getTime() + 10 * 60_000))).toBe(0);
    expect(await expireSeatHolds(new Date(realNow.getTime() + 31 * 60_000))).toBe(1);
    expect(h.db.meetupRsvp.rows).toHaveLength(0);
    expect(provider.calls.some((c) => c.name === 'cancel' && c.args.id === 'pi_1')).toBe(true);
  });

  it('keeps a seat whose card is already held', async () => {
    const realNow = new Date();
    h.db.meetup.rows[0].startsAt = new Date(realNow.getTime() + 72 * 3_600_000);
    await rsvp('u1', 'm1', realNow);
    provider.piStatus = 'requires_capture';
    expect(await expireSeatHolds(new Date(realNow.getTime() + 60 * 60_000))).toBe(0);
    expect(h.db.meetupRsvp.rows).toHaveLength(1);
  });
});

describe('joining needs an open area (client rule)', () => {
  const MIAMI = { id: 'mia', name: 'Miami', lat: 25.76, lng: -80.19, signupOpen: true, signupRadiusMi: 25 };
  const CLOSED = { statusCode: 403, code: 'SIGNUP_AREA_CLOSED' };
  const user = () => h.db.user.rows.find((u: any) => u.id === 'u1');
  const join: [string, () => Promise<any>][] = [
    ['free meetup', () => rsvp('u1', 'free', now)], ['paid meetup', () => rsvp('u1', 'm1', now)],
    ['free workshop', () => enrol('u1', 'wf', now)], ['paid workshop', () => enrol('u1', 'wp', now)],
  ];
  beforeEach(async () => {
    h.rules.SIGNUP_AREA_LIMIT = true;
    for (const t of ['city', 'signupWaitlist']) h.db[t] = table(t);
    await h.db.city.create({ data: MIAMI });
    Object.assign(user(), { signupAreaAt: null, lat: 33.75, lng: -84.39, homeCity: null });
    for (const [id, priceCents] of [['wf', 0], ['wp', PRICE]] as const) await h.db.workshop.create({ data: { id, hostId: 'host', title: 'Light', startsAt: inH(72), seats: 5, priceCents } });
  });

  it.each(join)('%s: refused outside, also for a creator, and nothing is written or charged', async (_n, go) => {
    await h.db.creatorProfile.create({ data: { id: 'cp-u1', userId: 'u1', status: 'APPROVED' } });
    await expect(go()).rejects.toMatchObject(CLOSED);
    expect([...h.db.meetupRsvp.rows, ...h.db.workshopEnrolment.rows]).toEqual([]);
    expect(provider.calls).toEqual([]);
    user().signupAreaAt = new Date();
    await go();
    expect([...h.db.meetupRsvp.rows, ...h.db.workshopEnrolment.rows]).toHaveLength(1);
  });

  it.each(join)('%s: a seat they already have still works, and they can leave', async (_n, go) => {
    user().signupAreaAt = new Date();
    await go();
    user().signupAreaAt = null;
    await expect(go()).resolves.toBeTruthy();
    const seat = h.db.meetupRsvp.rows[0];
    await (seat ? cancelRsvp('u1', seat.meetupId, now) : leave('u1', h.db.workshopEnrolment.rows[0].workshopId, now));
    await expect(go()).rejects.toMatchObject(CLOSED);
  });
});
