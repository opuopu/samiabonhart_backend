import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, makeProvider, table } from './booking/fakes';

// The host edits a meetup: who gets the right to a full refund, who is told, when it is approved again.
// And the strike that takes meetup access, until an admin lifts it.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, notify: vi.fn(), mail: vi.fn() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: h.notify }));
vi.mock('../src/lib/email', () => ({ sendEmail: h.mail }));
vi.mock('../src/lib/plus', async (real) => ({ ...(await real<object>()), isPlus: vi.fn(async () => true) }));

import app from '../src/app';
import { runMeetupReminders, runWorkshopReminders } from '../src/jobs/meetupJobs';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { updateMeetup } from '../src/modules/Meetup/meetup.edit';
import { attendeesFor } from '../src/modules/Meetup/meetup.attendees';
import { cancelMeetup, cancelRsvp, createMeetup, rsvp } from '../src/modules/Meetup/meetup.service';
import { listChat, sendChat } from '../src/modules/MeetupChat/meetupChat.service';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';
import { StrikeService } from '../src/modules/Strike/strike.service';

const now = new Date();
const inH = (n: number) => new Date(now.getTime() + n * 3_600_000);
const PRICE = 1500;
const LOST = { statusCode: 403, code: 'MEETUP_ACCESS_LOST' };

let provider: ReturnType<typeof makeProvider>;
const meetup = () => h.db.meetup.rows[0];
const refunds = () => provider.calls.filter((c) => c.name === 'refund').map((c) => c.args.amountCents);
const told = (type: string) => h.notify.mock.calls.filter((c) => c[1] === type);
const as = (id: string, extra: object = {}) => `Bearer ${jwt.sign({ id, ...extra }, 'test-secret')}`;
const admin = (method: 'patch' | 'post', path: string, body: object = {}) =>
  request(app)[method](`/api/v1/admin${path}`).set('Authorization', as('admin', { mfa: 1000 })).send(body);
const patch = (body: object, who = 'host') => request(app).patch('/api/v1/meetups/m1').set('Authorization', as(who)).send(body);

async function seat(userId: string, paymentStatus: string, pi: string | null = null) {
  await h.db.meetupRsvp.create({ data: { meetupId: 'm1', userId, paymentStatus, paymentIntentId: pi, amountCents: pi ? PRICE : 0 } });
  if (pi && paymentStatus !== 'PENDING') await h.db.ledgerEntry.create({ data: { kind: 'CHARGE', amountCents: PRICE, idempotencyKey: `meetup:m1:${pi}:charge` } });
}

beforeEach(async () => {
  const db: any = makeDb();
  const t = table('meetupRsvp', () => ({ paymentStatus: 'FREE', amountCents: 0, paymentIntentId: null, changedAt: null }));
  const find = t.findUnique.bind(t);
  t.findUnique = ({ where }: any) => find({ where: where.meetupId_userId ?? where });
  db.meetupRsvp = t;
  db.meetupChatMessage = table('meetupChatMessage');
  db.adminUser = table('adminUser');
  db.meetup = table('meetup', () => ({ cancelledAt: null, reminderAt: null, changedAt: null }), { rsvps: (m) => t.rows.filter((r: any) => r.meetupId === m.id) });
  h.db = db;
  clearBusinessRuleCache();
  const rules = { MEETUP_CAPACITY_MIN: 2, MEETUP_CAPACITY_MAX: 100, MEETUP_CHAT_OPEN_DAYS: 7, MEETUP_REMINDER_HOURS: 2, SIGNUP_AREA_LIMIT: false };
  for (const [key, value] of Object.entries(rules)) await db.businessRule.create({ data: { key, value } });
  h.notify.mockReset().mockResolvedValue(null);
  h.mail.mockReset().mockResolvedValue(true);
  await db.user.create({ data: { id: 'admin', email: 'admin@x.test', role: 'ADMIN' } });
  await db.adminUser.create({ data: { id: 'a1', email: 'admin@x.test', role: 'ADMIN', totpEnabledAt: new Date(1000) } });
  await db.user.create({ data: { id: 'host', role: 'CREATOR', idStatus: 'VERIFIED', blueCheck: true } });
  for (const id of ['ann', 'ben', 'cleo']) await db.user.create({ data: { id, role: 'CLIENT', idStatus: 'VERIFIED', blueCheck: true } });
  await db.creatorProfile.create({ data: { id: 'cp', userId: 'host' } });
  await db.meetup.create({
    data: { id: 'm1', hostId: 'host', title: 'Reel jam', description: null, placeText: 'Dupont Circle', lat: 38.91, lng: -77.04, approved: true, startsAt: inH(48), capacity: 5, priceCents: PRICE },
  });
  provider = makeProvider();
  setPaymentProvider(provider);
});

describe('PATCH /meetups/:id', () => {
  it('only the host, only before the start, and never a cancelled one', async () => {
    expect((await patch({ title: 'Mine now' }, 'ann')).status).toBe(404);
    expect((await patch({ title: 'Evening reel jam' })).status).toBe(200);
    meetup().cancelledAt = now;
    expect((await patch({ title: 'Back again' })).status).toBe(400);
    Object.assign(meetup(), { cancelledAt: null, startsAt: inH(-1) });
    expect((await patch({ title: 'Too late' })).status).toBe(400);
    expect(meetup().title).toBe('Evening reel jam');
  });

  it('refuses a body with nothing to change, half a point, unknown fields, a past start and selling text', async () => {
    for (const body of [{}, { lat: 1 }, { approved: true }, { hostId: 'ann' }, { startsAt: inH(-2).toISOString() }, { description: 'Tickets $20 at the door' }, { capacity: 1 }]) {
      expect((await patch(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(meetup()).toMatchObject({ approved: true, hostId: 'host', capacity: 5 });
  });

  it('nobody booked: title, time or place waits for approval again; description, seats and price do not', async () => {
    expect((await patch({ description: 'Bring a phone', capacity: 8, priceCents: 2000 })).body.data).toMatchObject({ approved: true, capacity: 8, priceCents: 2000 });
    expect((await patch({ description: '' })).body.data.description).toBeNull();
    for (const body of [{ title: 'Night jam' }, { startsAt: inH(9).toISOString() }, { placeText: 'Navy Yard', lat: 38.876, lng: -77.004 }]) {
      meetup().approved = true;
      expect((await patch(body)).body.data.approved, JSON.stringify(body)).toBe(false);
    }
    expect(meetup()).toMatchObject({ lat: 38.88, lng: -77, changedAt: null });
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.mail).not.toHaveBeenCalled();
  });

  it('with people booked the price is fixed and seats cannot drop below them, unpaid holds included', async () => {
    await seat('ann', 'PAID', 'pi_1');
    await seat('ben', 'PENDING', 'pi_2');
    await seat('cleo', 'FREE');
    expect((await patch({ priceCents: 9000 })).status).toBe(409);
    expect((await patch({ capacity: 2 })).status).toBe(409);
    expect((await patch({ capacity: 3, priceCents: PRICE })).status).toBe(200);
    expect(meetup()).toMatchObject({ capacity: 3, priceCents: PRICE, approved: true });
  });

  it('a new time tells everybody booked once, stays approved, and Makora is informed', async () => {
    await seat('ann', 'PAID', 'pi_1');
    await seat('ben', 'FREE');
    await seat('cleo', 'REFUNDED', 'pi_3');
    meetup().reminderAt = now;
    const startsAt = inH(30).toISOString();
    expect((await patch({ startsAt })).body.data.approved).toBe(true);
    await patch({ startsAt });
    expect(told('meetup.changed').map((c) => c[0]).sort()).toEqual(['ann', 'ben']);
    expect(told('meetup.changed')[0][2]).toMatchObject({ meetupId: 'm1', changed: ['time'] });
    expect(meetup().reminderAt).toBeNull();
    expect(h.db.auditLog.rows.map((a: any) => a.action)).toEqual(['MEETUP_CHANGED_BY_HOST']);
    expect(h.mail).toHaveBeenCalledTimes(1);
  });

  it('a booked meetup moves only to a start at least 24 hours away', async () => {
    await seat('ann', 'PENDING', 'pi_1');
    const soon = { statusCode: 409, code: 'MEETUP_TOO_SOON', message: 'People have booked. Choose a start at least 24 hours from now.' };
    await expect(updateMeetup('host', 'm1', { startsAt: new Date(inH(24).getTime() - 1) }, now)).rejects.toMatchObject(soon);
    expect(h.db.meetupRsvp.rows[0].changedAt).toBeNull();
    expect(h.notify).not.toHaveBeenCalled();
    expect((await updateMeetup('host', 'm1', { startsAt: inH(24) }, now)).startsAt).toEqual(inH(24));
    const res = await patch({ startsAt: inH(3).toISOString() });
    expect([res.status, res.body.code]).toEqual([409, 'MEETUP_TOO_SOON']);
  });

  it('in the last 24 hours the time and place of a booked meetup are fixed; text and more seats are not', async () => {
    await seat('ann', 'FREE');
    const late = { statusCode: 409, code: 'MEETUP_TOO_SOON', message: 'It starts in less than 24 hours. Cancel it if it cannot take place.' };
    meetup().startsAt = new Date(inH(24).getTime() - 1);
    await expect(updateMeetup('host', 'm1', { startsAt: inH(90) }, now)).rejects.toMatchObject(late);
    await expect(updateMeetup('host', 'm1', { placeText: 'Navy Yard', lat: 38.88, lng: -77 }, now)).rejects.toMatchObject(late);
    expect(await updateMeetup('host', 'm1', { title: 'Evening jam', description: 'Bring water', capacity: 9 }, now)).toMatchObject({ title: 'Evening jam', capacity: 9, approved: true });
    meetup().startsAt = inH(24);
    expect(await updateMeetup('host', 'm1', { placeText: 'Navy Yard', lat: 38.88, lng: -77 }, now)).toMatchObject({ placeText: 'Navy Yard' });
  });

  it('nobody booked: a given-up seat does not count and a near start is fine', async () => {
    await seat('ann', 'REFUNDED', 'pi_1');
    meetup().startsAt = inH(5);
    expect(await updateMeetup('host', 'm1', { startsAt: inH(1), placeText: 'Shaw' }, now)).toMatchObject({ approved: false, placeText: 'Shaw' });
  });

  it('a new title tells Makora, not the people booked, and gives no refund right', async () => {
    await seat('ann', 'PAID', 'pi_1');
    await patch({ title: 'Evening reel jam' });
    expect(told('meetup.changed')).toEqual([]);
    expect(h.mail).toHaveBeenCalledTimes(1);
    expect(h.db.meetupRsvp.rows[0].changedAt).toBeNull();
  });
});

describe('the refund after a change', () => {
  it('without a change a late cancel gives nothing back', async () => {
    await seat('ann', 'PAID', 'pi_1');
    expect(await cancelRsvp('ann', 'm1', inH(40))).toMatchObject({ refundCents: 0 });
  });

  it('full refund until the start, once, also with two presses at the same moment', async () => {
    await seat('ann', 'PAID', 'pi_1');
    await updateMeetup('host', 'm1', { placeText: 'Navy Yard', lat: 38.88, lng: -77 }, now);
    const almost = new Date(meetup().startsAt.getTime() - 60_000);
    const both = await Promise.all([cancelRsvp('ann', 'm1', almost), cancelRsvp('ann', 'm1', almost)]);
    expect(both.map((r) => r.refundCents).sort()).toEqual([0, PRICE]);
    expect(await cancelRsvp('ann', 'm1', almost)).toMatchObject({ refundCents: 0 });
    expect(refunds()).toEqual([PRICE]);
    expect(h.db.ledgerEntry.rows.filter((l: any) => l.kind === 'REFUND')).toHaveLength(1);
    // A cancel of the whole meetup afterwards does not pay again.
    await cancelMeetup('host', 'm1', now);
    expect(refunds()).toEqual([PRICE]);
  });

  it('not after the start', async () => {
    await seat('ann', 'PAID', 'pi_1');
    await updateMeetup('host', 'm1', { startsAt: inH(30) }, now);
    await expect(cancelRsvp('ann', 'm1', inH(30.1))).rejects.toMatchObject({ statusCode: 400 });
    expect(refunds()).toEqual([]);
  });

  it('somebody who joins after the change has the normal rules', async () => {
    await seat('ann', 'PAID', 'pi_1');
    await updateMeetup('host', 'm1', { startsAt: inH(30) }, now);
    await seat('ben', 'PAID', 'pi_2');
    expect(await cancelRsvp('ben', 'm1', inH(20))).toMatchObject({ refundCents: 0 });
    expect(await cancelRsvp('ann', 'm1', inH(20))).toMatchObject({ refundCents: PRICE });
  });

  it('a price that changed while the card sheet was being opened is not charged', async () => {
    const open = provider.createPaymentIntent;
    provider.createPaymentIntent = async (args: any) => {
      meetup().priceCents = 4000;
      return open(args);
    };
    await expect(rsvp('ann', 'm1', now)).rejects.toMatchObject({ statusCode: 409 });
    expect(h.db.meetupRsvp.rows).toHaveLength(0);
    expect(provider.calls.some((c) => c.name === 'cancel')).toBe(true);
  });
});

describe('approval and reminders', () => {
  it('the host is told once that the meetup is approved', async () => {
    meetup().approved = false;
    await Promise.all([admin('patch', '/meetups/m1/approval', { approved: true }), admin('patch', '/meetups/m1/approval', { approved: true })]);
    await admin('patch', '/meetups/m1/approval', { approved: true });
    expect(told('meetup.approved').map((c) => [c[0], c[2]])).toEqual([['host', { meetupId: 'm1' }]]);
  });

  it('a workshop reminder goes once to the host and everyone with a seat', async () => {
    await h.db.workshop.create({ data: { id: 'w1', hostId: 'host', title: 'Edit basics', placeText: 'Studio 4', startsAt: inH(1), cancelledAt: null, reminderAt: null } });
    await h.db.workshop.create({ data: { id: 'w2', hostId: 'host', title: 'Later', placeText: 'Studio 4', startsAt: inH(6), cancelledAt: null, reminderAt: null } });
    await h.db.workshop.create({ data: { id: 'w3', hostId: 'host', title: 'Off', placeText: 'Studio 4', startsAt: inH(1), cancelledAt: now, reminderAt: null } });
    for (const [userId, paymentStatus] of [['ann', 'PAID'], ['ben', 'FREE'], ['cleo', 'PENDING'], ['dee', 'REFUNDED']]) {
      await h.db.workshopEnrolment.create({ data: { workshopId: 'w1', userId, paymentStatus } });
    }
    await Promise.all([runWorkshopReminders(now), runWorkshopReminders(now)]);
    expect(await runWorkshopReminders(inH(0.2))).toBe(0);
    expect(told('workshop.reminder').map((c) => c[0]).sort()).toEqual(['ann', 'ben', 'host']);
    expect(told('workshop.reminder')[0][2]).toMatchObject({ workshopId: 'w1' });
  });

  it('a meetup moved to another time is reminded again for the new time', async () => {
    await seat('ann', 'FREE');
    // Reminded early because the admin set the hours high.
    Object.assign(meetup(), { startsAt: inH(30), reminderAt: now });
    await updateMeetup('host', 'm1', { startsAt: inH(40) }, now);
    expect(await runMeetupReminders(now)).toBe(0);
    expect(await runMeetupReminders(inH(39))).toBe(2);
    expect(await runMeetupReminders(inH(39.1))).toBe(0);
  });
});

describe('the strike that takes meetup access', () => {
  const input = { title: 'Photo walk', placeText: 'Capitol Hill', lat: 38.89, lng: -77, startsAt: inH(50), capacity: 5 };
  const strike = (userId: string, level: string) => h.db.strike.create({ data: { id: `${userId}-s`, userId, level, reason: 'off-app' } });

  it('blocks hosting, editing, joining and the circle chat', async () => {
    await seat('ann', 'FREE');
    await strike('host', 'TRUSTED_LOSS');
    await strike('ann', 'TRUSTED_LOSS');
    await strike('ben', 'TRUSTED_LOSS');
    await expect(createMeetup('host', input, now)).rejects.toMatchObject(LOST);
    await expect(updateMeetup('host', 'm1', { title: 'Other name' }, now)).rejects.toMatchObject(LOST);
    await expect(rsvp('ben', 'm1', now)).rejects.toMatchObject(LOST);
    await expect(listChat('m1', 'ann', now)).rejects.toMatchObject(LOST);
    await expect(sendChat('m1', 'ann', 'hello', now)).rejects.toMatchObject(LOST);
    await expect(listChat('m1', 'host', now)).rejects.toMatchObject(LOST);
    const res = await patch({ title: 'Other name' });
    expect([res.status, res.body.code]).toEqual([403, 'MEETUP_ACCESS_LOST']);
    meetup().approved = false;
    expect((await admin('patch', '/meetups/m1/approval', { approved: true })).status).toBe(409);
    expect(h.db.meetup.rows).toHaveLength(1);
  });

  it('a warning blocks nothing, and money is never stuck: leaving and cancelling stay open', async () => {
    await strike('ben', 'WARNING');
    await seat('ann', 'PAID', 'pi_1');
    await strike('ann', 'TRUSTED_LOSS');
    await strike('host', 'TRUSTED_LOSS');
    await expect(rsvp('ben', 'm1', now)).resolves.toMatchObject({ paymentPending: true });
    meetup().startsAt = inH(60);
    expect(await cancelRsvp('ann', 'm1', now)).toMatchObject({ refundCents: PRICE });
    expect(await cancelMeetup('host', 'm1', now)).toMatchObject({ cancelled: true });
  });

  it('an admin lifts it: access is back, it is told and logged once, and it no longer counts', async () => {
    await strike('ann', 'TRUSTED_LOSS');
    const res = await admin('post', '/strikes/ann-s/lift', { reason: 'Mixed up two people' });
    expect(res.status).toBe(200);
    expect(res.body.data.liftedAt).toBeTruthy();
    expect((await admin('post', '/strikes/ann-s/lift')).status).toBe(409);
    expect((await admin('post', '/strikes/nope/lift')).status).toBe(404);
    await expect(rsvp('ann', 'm1', now)).resolves.toMatchObject({ paymentPending: true });
    expect(await StrikeService.mine('ann')).toEqual([]);
    expect(told('policy.strike_lifted')).toHaveLength(1);
    expect(h.db.auditLog.rows.map((a: any) => a.action)).toEqual(['STRIKE_LIFTED']);
  });

  it('a second strike of that kind still blocks after the first is lifted, and a removal cannot be lifted', async () => {
    await strike('ann', 'TRUSTED_LOSS');
    await h.db.strike.create({ data: { id: 'two', userId: 'ann', level: 'TRUSTED_LOSS', reason: 'again' } });
    await admin('post', '/strikes/two/lift');
    await expect(rsvp('ann', 'm1', now)).rejects.toMatchObject(LOST);
    await h.db.strike.create({ data: { id: 'gone', userId: 'ben', level: 'REMOVAL', reason: 'x' } });
    expect((await admin('post', '/strikes/gone/lift')).status).toBe(409);
  });

  it('members cannot lift a strike', async () => {
    await strike('ann', 'TRUSTED_LOSS');
    const res = await request(app).post('/api/v1/admin/strikes/ann-s/lift').set('Authorization', as('ann')).send({});
    expect(res.status).toBe(403);
    expect(h.db.strike.rows[0].liftedAt).toBeNull();
  });
});

describe('attendees', () => {
  const live = { status: 'APPROVED', idStatus: 'VERIFIED', payoutReady: true, marketOpen: true };
  const person = (id: string, over: object = {}) => ({ id, displayName: `${id} Stone`, handle: `${id}_h`, avatarUrl: `${id}.jpg`, privateBrowsing: false, creator: null, ...over }) as any;

  it('live creators link to their page with following; others, hidden and blocked people do not', async () => {
    await h.db.favorite.create({ data: { userId: 'me', creatorId: 'c-ann' } });
    await h.db.favorite.create({ data: { userId: 'me', creatorId: 'c-eve' } });
    const rows = [
      person('ann', { creator: { id: 'c-ann', ...live } }), person('ben', { creator: { id: 'c-ben', ...live, marketOpen: false } }), person('cleo'),
      person('eve', { privateBrowsing: true, creator: { id: 'c-eve', ...live } }), person('bad', { creator: { id: 'c-bad', ...live } }),
    ];
    const out = await attendeesFor('me', 'm1', rows, new Set(['bad']));
    expect(out.map((a) => [a.userId, a.displayName, a.handle, a.isCreator, a.creatorId, a.following])).toEqual([
      ['ann', 'ann Stone', 'ann_h', true, 'c-ann', true], ['ben', 'ben Stone', 'ben_h', false, null, false],
      ['cleo', 'cleo Stone', 'cleo_h', false, null, false], [expect.stringMatching(/^p_/), 'eve', null, false, null, false],
    ]);
    // Older apps read these two.
    expect(out[0]).toMatchObject({ firstName: 'ann', photoUrl: 'ann.jpg' });
  });

  it('a hidden person still sees themselves in full', async () => {
    const [me] = await attendeesFor('eve', 'm1', [person('eve', { privateBrowsing: true })], new Set());
    expect(me).toMatchObject({ displayName: 'eve Stone', handle: 'eve_h' });
  });
});
