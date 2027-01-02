import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runStudioDepositRefunds, runStudioRequestExpiry } from '../../src/jobs/studioBookingJobs';
import { runStudioPaymentCheck } from '../../src/jobs/studioInvoiceJobs';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { createAccessToken } from '../../src/modules/Auth/auth.utils';
import { deleteMyAccount } from '../../src/modules/User/user.account';
import { api, bearer, fakeStripe, outbox, prisma, stripeWebhook, TUser, uniqueEmail, V1 } from './helpers';

type TMaker = TUser & { creatorId: string; account: string; handle: string; free: string; paid: string };
const MINUTE = 60_000;
const DAY = 86_400_000;
const NY = 'America/New_York';
const studio = fakeStripe.studio;
const weekly = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, [{ start: '09:00', end: '17:00' }]]));
const date = new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date(Date.now() + 10 * DAY));

let n = 0;
async function newMaker(tag: string): Promise<TMaker> {
  const email = uniqueEmail(tag);
  const handle = `${tag}_${++n}`;
  const u = await prisma.user.create({ data: { email, role: 'CREATOR', handle, emailVerifiedAt: new Date() } });
  const account = `acct_${handle}`;
  const c = await prisma.creatorProfile.create({ data: { userId: u.id, displayName: `${tag} Lens`, payoutAccountRef: account, payoutReady: true, availability: { timezone: NY, weekly } } });
  await prisma.subscription.create({ data: { userId: u.id, tier: 'STUDIO', status: 'ACTIVE', product: 'studio_monthly', period: 'MONTHLY', store: 'APPLE' } });
  const m = { id: u.id, email, token: createAccessToken({ id: u.id, email, role: 'CREATOR' }), refreshToken: '', creatorId: c.id, account, handle, free: '', paid: '' };
  m.free = (await call(m, 'post', '/services', { name: 'Call', durationMin: 60, priceCents: 5_000 })).body.data.id;
  m.paid = (await call(m, 'post', '/services', { name: 'Portrait', durationMin: 90, priceCents: 20_050, depositPct: 25 })).body.data.id;
  expect((await call(m, 'patch', '/booking-link', { on: true })).body.data).toMatchObject({ on: true, handle });
  return m;
}
const call = (m: TUser, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => {
  const r = api()[method](`${V1}/studio${path}`).set(bearer(m));
  return body ? r.send(body) : r;
};
// Each visitor has another address, so the limits per address do not stop the tests.
let ip = 0;
const from = () => `10.2.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`;
const open = (path: string) => api().get(`${V1}/public/studio${path}`).set('X-Forwarded-For', from());
const slots = async (m: TMaker, serviceId = m.free): Promise<string[]> => (await open(`/book/${m.handle}/slots?serviceId=${serviceId}&date=${date}`)).body.data.slots;
const ask = (m: TMaker, startsAt: string, extra: object = {}) =>
  api().post(`${V1}/public/studio/book/${m.handle}`).set('X-Forwarded-For', from()).send({ serviceId: m.free, name: 'Lena Ford', email: uniqueEmail('lena'), startsAt, ...extra });
const byToken = (publicToken: string) => prisma.studioBookingRequest.findUniqueOrThrow({ where: { publicToken }, include: { payments: true, event: { include: { client: true } } } });
/** Emails and notifications are sent in the background. */
const settle = () => new Promise((r) => setTimeout(r, 200));
const mails = (to: string) => outbox.filter((x) => x.to === to).map((x) => x.subject);
const told = (m: TMaker, requestId: string) => prisma.notification.count({ where: { userId: m.id, type: 'studio.booking_request', payload: { path: ['requestId'], equals: requestId } } });
const refundsOf = (url: string) => studio.refunds.filter((r) => r.paymentIntentId === studio.byUrl(url).paymentIntentId);
const done = (sessionId: string, account: string) => stripeWebhook('checkout.session.completed', { id: sessionId, object: 'checkout.session' }, { account });

async function asked(m: TMaker, startsAt: string, extra: object = {}) {
  const email = uniqueEmail('lena');
  const r = await ask(m, startsAt, { email, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { ...(await byToken(r.body.data.token)), token: r.body.data.token as string, url: r.body.data.checkoutUrl as string };
}
/** A request whose deposit is paid. */
async function askedAndPaid(m: TMaker, startsAt: string) {
  const r = await asked(m, startsAt, { serviceId: m.paid });
  await done(studio.pay(r.url).sessionId, m.account);
  return r;
}

let maker: TMaker;
beforeAll(async () => {
  await prisma.businessRule.update({ where: { key: 'STUDIO_ENABLED' }, data: { value: true } });
  clearBusinessRuleCache();
  maker = await newMaker('mira');
});
beforeEach(() => {
  outbox.length = 0;
  studio.refuseRefunds = false;
});

describe('the page and its times', () => {
  it('shows active services, is private to caches and search, and holds no private data', async () => {
    const r = await open(`/book/${maker.handle.toUpperCase()}`);
    expect(r.body.data).toMatchObject({ creatorName: 'mira Lens', businessName: 'mira Lens', timeZone: NY, handle: maker.handle });
    expect(r.body.data.services.map((s: { name: string }) => s.name)).toEqual(['Call', 'Portrait']);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-robots-tag']).toContain('noindex');
    for (const secret of [maker.id, maker.creatorId, maker.email, maker.account]) expect(JSON.stringify(r.body)).not.toContain(secret);
    expect(await slots(maker)).toHaveLength(15);
    expect(await slots(maker, maker.paid)).toHaveLength(14);
  });

  it('takes off Makora bookings, own events, other requests and vacation', async () => {
    const m = await newMaker('nora');
    const s = await slots(m);
    const guest = await prisma.user.create({ data: { email: uniqueEmail('guest'), handle: 'guest_n', role: 'CLIENT' } });
    const offer = await prisma.offer.create({ data: { creatorId: m.creatorId, title: 'Reel', mode: 'FORME', durationMin: 60, priceCents: 9_000 } as never });
    await prisma.booking.create({
      data: {
        clientId: guest.id, creatorId: m.creatorId, offerId: offer.id, offerTitle: 'Reel', durationMin: 60, status: 'ACCEPTED', acceptedAt: new Date(), startsAt: new Date(s[0]),
        whereKind: 'MY_LOCATION', platforms: [], vibes: [], priceCents: 9_000, platformFeeCents: 900, creatorCents: 8_100, sessionCode: '1234', expiresAt: new Date(),
      } as never,
    });
    await call(m, 'post', '/events', { title: 'Lunch', startsAt: s[4], endsAt: s[6] });
    await asked(m, s[10]);
    expect(await slots(m)).toEqual([2, 6, 7, 8, 12, 13, 14].map((i) => s[i]));
    await prisma.creatorProfile.update({ where: { id: m.creatorId }, data: { vacationUntil: new Date(s[13]) } });
    expect(await slots(m)).toEqual([s[13], s[14]]);
  });

  it('two visitors for one time: one gets it', async () => {
    const [time] = await slots(maker);
    const res = await Promise.all(Array.from({ length: 5 }, () => ask(maker, time)));
    expect(res.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(res.find((r) => r.status === 409)?.body.code).toBe('STUDIO_TIME_TAKEN');
    expect(await prisma.studioBookingRequest.count({ where: { creatorId: maker.creatorId, startsAt: new Date(time) } })).toBe(1);
  });

  it('refuses times that were never offered, and another creator\'s service', async () => {
    const other = await newMaker('omar');
    const [time] = await slots(other);
    expect((await ask(other, new Date(Date.parse(time) + 10 * MINUTE).toISOString())).body.code).toBe('STUDIO_TIME_TAKEN');
    expect((await ask(other, new Date(Date.parse(time) - 3_600_000).toISOString())).body.code).toBe('STUDIO_TIME_TAKEN');
    expect((await ask(other, new Date(Date.now() - DAY).toISOString())).body.code).toBe('STUDIO_TIME_TAKEN');
    expect((await ask(other, time, { serviceId: maker.free })).status).toBe(404);
    expect((await open(`/book/${other.handle}/slots?serviceId=${maker.free}&date=${date}`)).status).toBe(404);
    expect((await ask(other, time, { email: 'nobody' })).status).toBe(400);
  });

  it('a filled hidden field looks fine and saves nothing', async () => {
    const before = await prisma.studioBookingRequest.count();
    const r = await ask(maker, (await slots(maker))[0], { website: 'https://spam.test' });
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ token: expect.stringMatching(/^[\w-]{43}$/), checkoutUrl: null });
    expect(await prisma.studioBookingRequest.count()).toBe(before);
  });
});

describe('when the link does not work', () => {
  it('page, times and asking answer 404; an older request stays readable and can be declined', async () => {
    const m = await newMaker('zoe');
    const [time, , , , later] = await slots(m);
    const r = await askedAndPaid(m, time);
    const check = async (works: boolean) => {
      const res = await Promise.all([open(`/book/${m.handle}`), open(`/book/${m.handle}/slots?serviceId=${m.free}&date=${date}`), ...(works ? [] : [ask(m, later)])]);
      expect(res.map((x) => x.status)).toEqual(works ? [200, 200] : [404, 404, 404]);
      expect((await open(`/request/${r.token}`)).status).toBe(200);
    };
    await check(true);
    await call(m, 'patch', '/booking-link', { on: false });
    await check(false);
    await call(m, 'patch', '/booking-link', { on: true });
    await prisma.businessRule.update({ where: { key: 'STUDIO_ENABLED' }, data: { value: false } });
    clearBusinessRuleCache();
    await check(false);
    await prisma.businessRule.update({ where: { key: 'STUDIO_ENABLED' }, data: { value: true } });
    clearBusinessRuleCache();
    await prisma.user.update({ where: { id: m.id }, data: { suspendedAt: new Date() } });
    await check(false);
    await prisma.user.update({ where: { id: m.id }, data: { suspendedAt: null } });
    await check(true);
    await prisma.subscription.updateMany({ where: { userId: m.id }, data: { status: 'EXPIRED' } });
    await check(false);
    expect((await call(m, 'post', `/requests/${r.id}/accept`)).status).toBe(403);
    expect((await call(m, 'post', `/requests/${r.id}/decline`)).body.data.status).toBe('DECLINED');
    expect(refundsOf(r.url)).toEqual([expect.objectContaining({ amountCents: 5_013 })]);
    expect((await open(`/request/${'a'.repeat(43)}`)).status).toBe(404);
    expect((await open('/book/nobody_here')).status).toBe(404);
  });

  it('needs an active service, and payouts for deposits', async () => {
    const m = await newMaker('lou');
    await call(m, 'patch', '/booking-link', { on: false });
    await call(m, 'patch', `/services/${m.free}`, { active: false });
    await prisma.creatorProfile.update({ where: { id: m.creatorId }, data: { payoutReady: false } });
    expect((await call(m, 'patch', '/booking-link', { on: true })).body.code).toBe('STUDIO_PAYOUT_NOT_READY');
    await call(m, 'patch', `/services/${m.paid}`, { active: false });
    expect((await call(m, 'patch', '/booking-link', { on: true })).body.code).toBe('STUDIO_NO_SERVICE');
    expect((await call(m, 'patch', `/services/${m.free}`, { depositPct: 50 })).body.code).toBe('STUDIO_PAYOUT_NOT_READY');
    expect((await call(m, 'post', '/services', { name: 'Film', durationMin: 60, priceCents: 5_000, depositPct: 50 })).body.code).toBe('STUDIO_PAYOUT_NOT_READY');
    await call(m, 'patch', `/services/${m.free}`, { active: true });
    await call(m, 'patch', `/services/${m.paid}`, { active: true, name: 'Portraits' });
    expect((await call(m, 'patch', '/booking-link', { on: true })).body.data.on).toBe(true);
    expect((await open(`/book/${m.handle}`)).body.data.services.map((s: { id: string }) => s.id)).toEqual([m.free]);
    await prisma.creatorProfile.update({ where: { id: m.creatorId }, data: { payoutReady: true } });
    expect((await call(m, 'patch', `/services/${m.free}`, { priceCents: 100, depositPct: 10 })).body.code).toBe('STUDIO_DEPOSIT_TOO_SMALL');
  });
});

describe('asking, accepting and declining', () => {
  it('accepting twice at once makes one client and one event', async () => {
    const r = await asked(maker, (await slots(maker))[0], { message: 'For my shop' });
    await settle();
    expect(mails(r.email)).toEqual(['mira Lens got your request']);
    expect(await told(maker, r.id)).toBe(1);
    expect((await call(maker, 'get', '/requests?status=PENDING')).body.data[0]).toMatchObject({ id: r.id, message: 'For my shop', depositPaid: false, status: 'PENDING' });

    const res = await Promise.all([1, 2, 3].map(() => call(maker, 'post', `/requests/${r.id}/accept`)));
    expect(res.map((x) => x.status)).toEqual([200, 200, 200]);
    const after = await byToken(r.token);
    expect(after).toMatchObject({ status: 'ACCEPTED', event: { source: 'BOOKING_REQUEST', title: 'Call', client: { email: r.email, name: 'Lena Ford', source: 'OWN' } } });
    expect(await prisma.studioEvent.count({ where: { requestId: r.id } })).toBe(1);
    expect(await prisma.studioClient.count({ where: { creatorId: maker.creatorId, email: r.email } })).toBe(1);
    expect(mails(r.email).filter((s) => s.includes('confirmed'))).toHaveLength(1);
    expect(outbox.find((x) => x.subject.includes('confirmed'))?.replyTo).toBe(maker.email);
    expect((await call(maker, 'post', `/requests/${r.id}/decline`)).body.code).toBe('STUDIO_REQUEST_CLOSED');

    // The same person again: the client they already are, with the name the creator gave.
    await prisma.studioClient.updateMany({ where: { email: r.email }, data: { name: 'Lena (shop)', archivedAt: new Date() } });
    const again = await asked(maker, (await slots(maker))[0], { email: r.email.toUpperCase() });
    await call(maker, 'post', `/requests/${again.id}/accept`);
    expect(await prisma.studioClient.findMany({ where: { creatorId: maker.creatorId, email: r.email } })).toEqual([expect.objectContaining({ name: 'Lena (shop)', archivedAt: null })]);
  });

  it('does not accept a time that was filled in the meantime', async () => {
    const r = await asked(maker, (await slots(maker))[0]);
    await call(maker, 'post', '/events', { title: 'Dentist', startsAt: r.startsAt.toISOString(), endsAt: new Date(r.startsAt.getTime() + 30 * MINUTE).toISOString() });
    expect((await call(maker, 'post', `/requests/${r.id}/accept`)).body.code).toBe('STUDIO_TIME_TAKEN');
    expect((await call(maker, 'post', `/requests/${r.id}/decline`)).body.data.status).toBe('DECLINED');
    expect(mails(r.email)).toContain('mira Lens cannot take your request');
  });

  it('another creator gets 404', async () => {
    const other = await newMaker('pia');
    const r = await asked(maker, (await slots(maker))[0]);
    expect((await call(other, 'get', `/requests/${r.id}`)).status).toBe(404);
    for (const a of ['accept', 'decline']) expect((await call(other, 'post', `/requests/${r.id}/${a}`)).status).toBe(404);
    expect((await call(other, 'get', '/requests')).body.data).toEqual([]);
    expect((await byToken(r.token)).status).toBe('PENDING');
  });
});

describe('deposits', () => {
  it('the creator hears of it when it is paid; decline sends it back once', async () => {
    const r = await asked(maker, (await slots(maker, maker.paid))[0], { serviceId: maker.paid });
    await settle();
    expect(r).toMatchObject({ status: 'AWAITING_DEPOSIT', depositCents: 5_013 });
    expect(Math.round((r.expiresAt.getTime() - r.createdAt.getTime()) / MINUTE)).toBe(30);
    expect([await told(maker, r.id), mails(r.email).length]).toEqual([0, 0]);
    expect((await call(maker, 'get', '/requests')).body.data.some((x: { id: string }) => x.id === r.id)).toBe(false);
    expect((await call(maker, 'post', `/requests/${r.id}/accept`)).body.code).toBe('STUDIO_DEPOSIT_NOT_PAID');
    expect((await open(`/request/${r.token}`)).body.data).toMatchObject({ status: 'AWAITING_DEPOSIT', checkoutUrl: r.url, depositPaid: false, handle: maker.handle });

    // Paid, and the page is opened before the webhook comes.
    expect(studio.pay(r.url)).toMatchObject({ accountId: maker.account, amountCents: 5_013 });
    expect((await open(`/request/${r.token}`)).body.data).toMatchObject({ status: 'PENDING', checkoutUrl: null, depositPaid: true });
    await done(studio.byUrl(r.url).sessionId, maker.account);
    await settle();
    const paid = await byToken(r.token);
    expect(Math.round((paid.expiresAt.getTime() - Date.now()) / 3_600_000)).toBe(48);
    expect([await told(maker, r.id), mails(r.email).length]).toEqual([1, 1]);

    await Promise.all([1, 2, 3].map(() => call(maker, 'post', `/requests/${r.id}/decline`)));
    await runStudioDepositRefunds();
    expect(refundsOf(r.url)).toEqual([expect.objectContaining({ amountCents: 5_013 })]);
    expect(outbox.filter((x) => x.to === r.email && x.subject.includes('cannot take') && x.text.includes('$50.13'))).toHaveLength(1);
  });

  it('a refund that Stripe refuses is tried again by the job', async () => {
    const r = await askedAndPaid(maker, (await slots(maker, maker.paid))[0]);
    studio.refuseRefunds = true;
    expect((await call(maker, 'post', `/requests/${r.id}/decline`)).body.data.status).toBe('DECLINED');
    await runStudioDepositRefunds();
    expect(refundsOf(r.url)).toHaveLength(0);
    studio.refuseRefunds = false;
    studio.loseRefundAnswer = true;
    await runStudioDepositRefunds();
    await runStudioDepositRefunds();
    await runStudioDepositRefunds();
    expect(refundsOf(r.url)).toHaveLength(1);
    expect((await byToken(r.token)).payments[0]).toMatchObject({ status: 'REFUNDED', refundedCents: 5_013 });
  });

  it('no answer in time: ended, refunded once, and the time is free again', async () => {
    const time = (await slots(maker, maker.paid))[0];
    const r = await askedAndPaid(maker, time);
    expect(await slots(maker, maker.paid)).not.toContain(time);
    await prisma.studioBookingRequest.update({ where: { id: r.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await call(maker, 'post', `/requests/${r.id}/accept`)).body.code).toBe('STUDIO_REQUEST_CLOSED');
    await Promise.all([runStudioRequestExpiry(), runStudioRequestExpiry()]);
    await runStudioRequestExpiry();
    expect((await byToken(r.token)).status).toBe('EXPIRED');
    expect(refundsOf(r.url)).toHaveLength(1);
    expect(outbox.filter((x) => x.to === r.email && x.subject.includes('has ended') && x.text.includes('$50.13'))).toHaveLength(1);
    expect(await slots(maker, maker.paid)).toContain(time);
  });

  it('a payment that lands after the hold goes back, and never takes the time of the next visitor', async () => {
    const time = (await slots(maker, maker.paid))[0];
    const end = (id: string) => prisma.studioBookingRequest.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    // Paid too late.
    const late = await asked(maker, time, { serviceId: maker.paid });
    await end(late.id);
    await done(studio.pay(late.url).sessionId, maker.account);
    expect((await byToken(late.token)).status).toBe('EXPIRED');
    expect(refundsOf(late.url)).toEqual([expect.objectContaining({ amountCents: 5_013 })]);
    expect(mails(late.email)).toEqual(['Your request to mira Lens has ended']);

    // Paid in time, but heard of late, when somebody else has the time.
    const first = await asked(maker, time, { serviceId: maker.paid });
    studio.pay(first.url).paidAt = new Date(Date.now() - 5_000);
    await end(first.id);
    const second = await asked(maker, time, { serviceId: maker.paid });
    await runStudioRequestExpiry();
    expect((await byToken(first.token)).status).toBe('EXPIRED');
    expect(refundsOf(first.url)).toHaveLength(1);
    expect((await byToken(second.token)).status).toBe('AWAITING_DEPOSIT');

    // Never paid: the checkout is closed, so it cannot be paid any more.
    await end(second.id);
    await runStudioRequestExpiry();
    expect(studio.byUrl(second.url).open).toBe(false);
    await runStudioPaymentCheck();
    expect([refundsOf(first.url).length, mails(second.email).length, await told(maker, first.id)]).toEqual([1, 0, 0]);
  });
});

describe('deleting an event that came from the booking link', () => {
  const accepted = async (m: TMaker) => {
    const r = await askedAndPaid(m, (await slots(m, m.paid))[0]);
    expect((await call(m, 'post', `/requests/${r.id}/accept`)).status).toBe(200);
    await settle();
    outbox.length = 0;
    return { ...r, eventId: (await byToken(r.token)).event?.id as string };
  };
  const cancelMails = (to: string) => outbox.filter((x) => x.to === to && x.subject.includes('is cancelled'));

  it('before it starts: cancelled and refunded once, also twice at once and after the plan ended', async () => {
    const m = await newMaker('ruth');
    const r = await accepted(m);
    expect((await call(m, 'get', `/events/${r.eventId}`)).body.data).toMatchObject({ source: 'BOOKING_REQUEST', requestId: r.id, depositPaidCents: 5_013 });
    const own = (await call(m, 'post', '/events', { title: 'Lunch', startsAt: new Date(r.startsAt.getTime() + DAY), endsAt: new Date(r.startsAt.getTime() + DAY + MINUTE) })).body.data;
    expect(own).toMatchObject({ source: 'OWN', requestId: null, depositPaidCents: 0 });
    const items = (await call(m, 'get', `/calendar?from=${date}&to=${new Date(r.startsAt.getTime() + 2 * DAY).toISOString().slice(0, 10)}`)).body.data;
    expect(items.map((i: { source: string; requestId: string | null }) => [i.source, i.requestId])).toEqual([['BOOKING_REQUEST', r.id], ['OWN', null]]);
    expect((await open(`/request/${r.token}`)).body.data).toMatchObject({ status: 'ACCEPTED', cancelled: false });
    const other = await newMaker('saul');
    expect((await call(other, 'delete', `/events/${r.eventId}`)).status).toBe(404);

    await prisma.subscription.updateMany({ where: { userId: m.id }, data: { status: 'EXPIRED' } });
    const res = await Promise.all([1, 2, 3].map(() => call(m, 'delete', `/events/${r.eventId}`)));
    for (const x of res) expect([200, 404]).toContain(x.status);
    expect(res.some((x) => x.status === 200)).toBe(true);
    await runStudioDepositRefunds();
    expect(refundsOf(r.url)).toEqual([expect.objectContaining({ amountCents: 5_013 })]);
    expect(cancelMails(r.email)).toHaveLength(1);
    expect(cancelMails(r.email)[0].text).toContain('$50.13');
    expect((await open(`/request/${r.token}`)).body.data).toMatchObject({ status: 'DECLINED', cancelled: true });
    expect((await call(m, 'delete', `/events/${own.id}`)).status).toBe(200);
    expect((await call(m, 'get', `/calendar?from=${date}&to=${date}`)).body.data).toEqual([]);
  });

  it('a refused refund is tried again by the job', async () => {
    const r = await accepted(maker);
    studio.refuseRefunds = true;
    expect((await call(maker, 'delete', `/events/${r.eventId}`)).status).toBe(200);
    await runStudioDepositRefunds();
    expect(refundsOf(r.url)).toHaveLength(0);
    studio.refuseRefunds = false;
    await runStudioDepositRefunds();
    await runStudioDepositRefunds();
    expect(refundsOf(r.url)).toHaveLength(1);
    expect(cancelMails(r.email)).toHaveLength(1);
  });

  it('moving it into the past first does not keep the deposit; a past one is only removed', async () => {
    const past = { startsAt: new Date(Date.now() - DAY), endsAt: new Date(Date.now() - DAY + 90 * MINUTE) };
    const moved = await accepted(maker);
    expect((await call(maker, 'patch', `/events/${moved.eventId}`, past)).status).toBe(200);
    await call(maker, 'delete', `/events/${moved.eventId}`);
    expect(refundsOf(moved.url)).toHaveLength(1);

    const done = await accepted(maker);
    await prisma.studioBookingRequest.update({ where: { id: done.id }, data: { startsAt: past.startsAt } });
    await prisma.studioEvent.update({ where: { id: done.eventId }, data: past });
    expect((await call(maker, 'delete', `/events/${done.eventId}`)).status).toBe(200);
    await runStudioDepositRefunds();
    expect(await byToken(done.token)).toMatchObject({ status: 'ACCEPTED', event: null });
    expect([refundsOf(done.url).length, outbox.filter((x) => x.to === done.email).length]).toEqual([0, 0]);
  });

  it('a declined request is not shown as cancelled', async () => {
    const r = await asked(maker, (await slots(maker))[0]);
    await call(maker, 'post', `/requests/${r.id}/decline`);
    expect((await open(`/request/${r.token}`)).body.data).toMatchObject({ status: 'DECLINED', cancelled: false });
  });
});

describe('people the creator met on Makora (R1)', () => {
  it('get the same answer as a stranger; only their own mailbox is told, and a deposit goes back', async () => {
    const m = await newMaker('tess');
    const known = await prisma.user.create({ data: { email: uniqueEmail('known'), handle: 'known_t', role: 'CLIENT' } });
    const offer = await prisma.offer.create({ data: { creatorId: m.creatorId, title: 'Reel', mode: 'FORME', durationMin: 60, priceCents: 9_000 } as never });
    await prisma.booking.create({
      data: {
        clientId: known.id, creatorId: m.creatorId, offerId: offer.id, offerTitle: 'Reel', durationMin: 60, status: 'RELEASED', acceptedAt: new Date(), startsAt: new Date(Date.now() - DAY),
        whereKind: 'MY_LOCATION', platforms: [], vibes: [], priceCents: 9_000, platformFeeCents: 900, creatorCents: 8_100, sessionCode: '1234', expiresAt: new Date(),
      } as never,
    });
    const s = await slots(m);
    const seen = async (email: string, serviceId: string, startsAt: string) => {
      const r = await ask(m, startsAt, { email, serviceId });
      const v = (await open(`/request/${r.body.data.token}`)).body.data;
      return { token: r.body.data.token as string, url: r.body.data.checkoutUrl as string, looks: { status: r.status, keys: Object.keys(r.body.data), pays: !!r.body.data.checkoutUrl, message: r.body.message, view: { ...v, startsAt: 0, checkoutUrl: !!v.checkoutUrl } } };
    };
    const a = await seen(known.email, m.free, s[0]);
    const b = await seen(uniqueEmail('new'), m.free, s[2]);
    expect(a.looks).toEqual(b.looks);
    const c = await seen(known.email.toUpperCase(), m.paid, s[4]);
    const d = await seen(uniqueEmail('new'), m.paid, s[8]);
    expect(c.looks).toEqual(d.looks);
    await settle();
    expect(mails(known.email)).toEqual(['Please book tess Lens in Makora', 'Please book tess Lens in Makora']);

    const id = (await byToken(a.token)).id;
    expect((await call(m, 'post', `/requests/${id}/accept`)).body.code).toBe('STUDIO_MAKORA_CLIENT');
    expect(await prisma.studioEvent.count({ where: { creatorId: m.creatorId } })).toBe(0);
    expect((await call(m, 'post', `/requests/${id}/decline`)).body.data.status).toBe('DECLINED');
    await done(studio.pay(c.url).sessionId, m.account);
    expect((await byToken(c.token)).status).toBe('EXPIRED');
    expect(refundsOf(c.url)).toHaveLength(1);
  });
});

describe('a creator who deletes the account', () => {
  it('open and coming bookings end, and every deposit goes back once', async () => {
    const m = await newMaker('vera');
    const s = await slots(m, m.paid);
    const pending = await askedAndPaid(m, s[0]);
    const accepted = await askedAndPaid(m, s[3]);
    expect((await call(m, 'post', `/requests/${accepted.id}/accept`)).status).toBe(200);
    const unpaid = await asked(m, s[6], { serviceId: m.paid });
    const plain = await asked(m, s[9]);
    await prisma.authCode.deleteMany({ where: { email: m.email } });
    const { sendDeleteCode } = await import('../../src/modules/User/user.account');
    await sendDeleteCode(m.id);
    const code = /\b(\d{4,8})\b/.exec(outbox.filter((x) => x.to === m.email).pop()?.text ?? '')?.[1];
    await deleteMyAccount(m.id, { code });
    for (const r of [pending, accepted, plain]) expect(mails(r.email), r.id).toContain('Your time with vera Lens is cancelled');
    expect(mails(unpaid.email)).toEqual([]);

    studio.pay(unpaid.url);
    outbox.length = 0;
    await runStudioRequestExpiry();
    await runStudioDepositRefunds();
    await runStudioDepositRefunds();
    for (const r of [pending, accepted, unpaid]) expect(refundsOf(r.url), r.serviceName).toHaveLength(1);
    expect(outbox).toHaveLength(0);
    const left = await prisma.studioBookingRequest.findMany({ where: { creatorId: m.creatorId } });
    expect(left.map((r) => [r.status, r.email]).sort()).toEqual([['DECLINED', ''], ['EXPIRED', ''], ['EXPIRED', '']]);
    expect((await open(`/request/${pending.token}`)).status).toBe(404);
  });
});
