import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed, table } from './booking/fakes';

// ADR-0020 chat offers, over HTTP with the real booking, payment and job code.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, notify: vi.fn() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: h.notify }));

import app from '../src/app';
import { runAcceptRecovery, runExpiry } from '../src/jobs/bookingJobs';
import { runChatOfferCompletion, runChatOfferExpiry } from '../src/jobs/chatOfferJobs';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { confirmMissedPayments } from '../src/modules/Payment/payment.confirm';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';
import { handleStripeEvent } from '../src/modules/Payment/payment.service';

const CLIENT = 'client-1';
const MAKER = 'creator-user-1';
const CONV = '7f1f8f4e-0f43-4a53-9a5e-0d2d6f3d9b21';
const CHAT_BOOKING = '7f1f8f4e-0f43-4a53-9a5e-0d2d6f3d9b22';
const SOURCE = '7f1f8f4e-0f43-4a53-9a5e-0d2d6f3d9b23';
const PRICE = 4000;

let provider: ReturnType<typeof makeProvider>;
const call = (id: string, method: 'get' | 'post', path: string, body: object = {}, key?: string) => {
  const r = request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${jwt.sign({ id }, 'test-secret')}`);
  if (key) r.set('Idempotency-Key', key);
  return method === 'get' ? r : r.send(body);
};
const setRule = async (key: string, value: unknown) => {
  await h.db.businessRule.deleteMany({ where: { key } });
  await h.db.businessRule.create({ data: { key, value } });
  clearBusinessRuleCache();
};
const plus = (userId: string) => h.db.subscription.create({ data: { userId, status: 'ACTIVE', periodEnd: inHours(100) } });
const body = (over: object = {}) => ({
  conversationId: CONV, title: 'Reel shoot', details: 'One hour in the park', durationMin: 60, format: 'IN_PERSON',
  priceCents: PRICE, startsAt: inHours(48).toISOString(), expiresIn: 'H24', ...over,
});
const send = (over: object = {}) => call(MAKER, 'post', '/chat-offers', body(over));
const sent = async (over: object = {}) => {
  const r = await send(over);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data;
};
const accept = (id: string, b: object = {}, key?: string) => call(CLIENT, 'post', `/chat-offers/${id}/accept`, b, key);
const offerRow = (id: string) => h.db.chatOffer.rows.find((o: any) => o.id === id);
const payments = (id: string) => h.db.booking.rows.filter((b: any) => b.chatOfferId === id);
const calls = (name: string) => provider.calls.filter((c) => c.name === name);
const ledger = (bookingId: string, kind?: string) => h.db.ledgerEntry.rows.filter((e: any) => e.bookingId === bookingId && (!kind || e.kind === kind));
const told = (type: string) => h.notify.mock.calls.filter((c) => c[1] === type);
const settle = () => new Promise((r) => setTimeout(r, 20));

let evt = 0;
/** The client pays: Stripe holds the card and sends the webhook. */
const webhook = (bookingId: string, id = `evt_${++evt}`) => {
  provider.piStatus = 'requires_capture';
  return handleStripeEvent({ id, type: 'payment_intent.amount_capturable_updated', data: { object: { id: `pi_${bookingId}`, amount_capturable: PRICE } } } as any);
};
/** No payment is live: nothing captured, and every unfinished payment is cancelled at Stripe. */
const nothingHeld = (id: string) => {
  expect(calls('capture')).toHaveLength(0);
  for (const b of payments(id)) {
    expect(b.status).not.toBe('ACCEPTED');
    if (b.paymentIntentId) expect(calls('cancel').some((c) => c.args.id === b.paymentIntentId)).toBe(true);
  }
};
const started = async (over: object = {}) => {
  const offer = await sent(over);
  const r = await accept(offer.id);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { offer, booking: r.body.data.booking, data: r.body.data };
};

beforeEach(async () => {
  h.notify.mockReset().mockResolvedValue(null);
  h.db = makeDb();
  for (const t of ['subscription', 'violation', 'block', 'conversation', 'idempotencyKey']) h.db[t] = table(t);
  h.db.$queryRaw = vi.fn(async () => []);
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  await seed(h.db);
  Object.assign(h.db.user.rows.find((u: any) => u.id === CLIENT), { role: 'CLIENT' });
  Object.assign(h.db.user.rows.find((u: any) => u.id === MAKER), { role: 'BOTH', blueCheck: true, creatorAccessAt: new Date() });
  await h.db.user.create({ data: { id: 'stranger', role: 'CLIENT' } });
  await h.db.conversation.create({ data: { id: CONV, clientId: CLIENT, creatorId: 'creator-1' } });
  await setRule('MIN_OFFER_PRICE_CENTS', 1500);
});

describe('sending', () => {
  it('creates the offer with the creator earnings and tells the client', async () => {
    const o = await sent();
    expect(o).toMatchObject({ conversationId: CONV, bookingId: null, clientId: CLIENT, creatorId: 'creator-1', status: 'OPEN', priceCents: PRICE, acceptedBookingId: null });
    expect(o.createdAt).toBeTruthy();
    expect(o.creatorCents).toBeGreaterThan(0);
    expect(o.creatorCents).toBeLessThan(PRICE);
    expect(h.db.offer.rows.find((x: any) => x.id === o.id)).toMatchObject({ kind: 'CHAT', active: false });
    await settle();
    expect(told('chat_offer.received')).toEqual([[CLIENT, 'chat_offer.received', { chatOfferId: o.id, conversationId: CONV }, expect.anything()]]);
    for (const who of [CLIENT, MAKER]) {
      const list = await call(who, 'get', `/chat-offers?conversationId=${CONV}`);
      expect(list.body.data.map((x: any) => x.id)).toEqual([o.id]);
    }
    expect((await call('stranger', 'get', `/chat-offers?conversationId=${CONV}`)).status).toBe(403);
    expect((await call(CLIENT, 'get', '/chat-offers')).status).toBe(400);
  });

  it('only the creator of the chat can send, and not across a block', async () => {
    expect((await call(CLIENT, 'post', '/chat-offers', body())).status).toBe(403);
    expect((await call('stranger', 'post', '/chat-offers', body())).status).toBe(403);
    await h.db.block.create({ data: { blockerId: CLIENT, blockedId: MAKER } });
    expect((await send()).status).toBe(404);
    expect(h.db.chatOffer.rows).toHaveLength(0);
  });

  it.each([
    ['price too low', { priceCents: 1400 }], ['price too high', { priceCents: 50100 }], ['cents', { priceCents: 4050 }],
    ['length', { durationMin: 50 }], ['both chats', { bookingId: CHAT_BOOKING }], ['no chat', { conversationId: undefined }],
    ['ends under 1 hour before the start', { startsAt: inHours(24.5).toISOString() }],
    ['contact in title', { title: 'text me 5 5 5 1 2 3 4 5 6 7' }], ['contact in details', { details: 'ana@mail.com' }],
  ])('400: %s', async (_n, over) => {
    expect((await send(over)).status).toBe(400);
    expect(h.db.chatOffer.rows).toHaveLength(0);
  });

  it('one open offer per chat: 409, also when the database index decides', async () => {
    await sent();
    expect((await send()).status).toBe(409);
    h.db.chatOffer.rows.splice(0);
    h.db.chatOffer.create = async () => { throw Object.assign(new Error('unique'), { code: 'P2002' }); };
    const before = h.db.offer.rows.length;
    expect((await send()).status).toBe(409);
    expect(h.db.offer.rows).toHaveLength(before);
  });

  it('an offer past its time does not block a new one', async () => {
    const o = await sent();
    offerRow(o.id).expiresAt = inHours(-1);
    await sent({ title: 'Second' });
    expect(offerRow(o.id).status).toBe('EXPIRED');
  });

  it('refuses a time the creator already has a booking', async () => {
    await h.db.booking.create({ data: { clientId: 'x', creatorId: 'creator-1', status: 'ACCEPTED', startsAt: inHours(47.5), durationMin: 60 } });
    expect((await send()).status).toBe(409);
    expect((await send({ startsAt: inHours(49).toISOString() })).status).toBe(201);
  });

  it('a remote offer needs a creator with Plus; a source offer must be their own', async () => {
    const r = await send({ format: 'VIDEO' });
    expect(r.status).toBe(402);
    expect(r.body).toMatchObject({ upgrade: true, reason: 'offer_requires_plus' });
    await h.db.offer.create({ data: { id: SOURCE, creatorId: 'other', kind: 'CUSTOM' } });
    expect((await send({ sourceOfferId: SOURCE })).status).toBe(404);
  });

  it('works in a booking chat and follows its message rules', async () => {
    await h.db.booking.create({ data: { id: CHAT_BOOKING, clientId: CLIENT, creatorId: 'creator-1', status: 'ACCEPTED', acceptedAt: new Date(), startsAt: inHours(5), durationMin: 60 } });
    const o = await sent({ conversationId: undefined, bookingId: CHAT_BOOKING });
    expect(o).toMatchObject({ bookingId: CHAT_BOOKING, conversationId: null });
    h.db.chatOffer.rows.splice(0);
    h.db.booking.rows[0].status = 'CANCELLED_BY_CLIENT';
    expect((await send({ conversationId: undefined, bookingId: CHAT_BOOKING })).status).toBe(403);
  });
});

describe('decline, cancel and expiry', () => {
  it('only the client declines, only the creator cancels, each once', async () => {
    const o = await sent();
    expect((await call(MAKER, 'post', `/chat-offers/${o.id}/decline`)).status).toBe(403);
    expect((await call(CLIENT, 'post', `/chat-offers/${o.id}/cancel`)).status).toBe(403);
    expect((await call(MAKER, 'post', `/chat-offers/${o.id}/accept`)).status).toBe(403);
    expect((await call(CLIENT, 'post', `/chat-offers/${o.id}/decline`)).body.data.status).toBe('DECLINED');
    expect((await call(CLIENT, 'post', `/chat-offers/${o.id}/decline`)).status).toBe(409);
    expect((await call(MAKER, 'post', `/chat-offers/${o.id}/cancel`)).status).toBe(409);
    expect((await accept(o.id)).status).toBe(409);
    await settle();
    expect(told('chat_offer.declined')).toHaveLength(1);
    const second = await sent();
    expect((await call(MAKER, 'post', `/chat-offers/${second.id}/cancel`)).body.data.status).toBe('CANCELLED');
  });

  it('the job expires an offer once and tells both', async () => {
    const o = await sent();
    expect(await runChatOfferExpiry()).toBe(0);
    expect(await runChatOfferExpiry(inHours(25))).toBe(1);
    expect(await runChatOfferExpiry(inHours(25))).toBe(0);
    expect(offerRow(o.id).status).toBe('EXPIRED');
    await settle();
    expect(told('chat_offer.expired').map((c) => c[0]).sort()).toEqual([CLIENT, MAKER]);
  });

  it('declines across a block without telling anyone', async () => {
    const o = await sent();
    await h.db.block.create({ data: { blockerId: CLIENT, blockedId: MAKER } });
    expect((await accept(o.id)).status).toBe(409);
    expect((await call(CLIENT, 'post', `/chat-offers/${o.id}/decline`)).status).toBe(200);
    await settle();
    expect(told('chat_offer.declined')).toHaveLength(0);
  });

  it.each(['cancel', 'decline', 'expiry'])('%s closes a started payment and a late hold is let go', async (how) => {
    const { offer, booking } = await started();
    if (how === 'expiry') await runChatOfferExpiry(inHours(25));
    else expect((await call(how === 'cancel' ? MAKER : CLIENT, 'post', `/chat-offers/${offer.id}/${how}`)).status).toBe(200);
    nothingHeld(offer.id);
    await webhook(booking.id);
    nothingHeld(offer.id);
    expect(offerRow(offer.id).status).toBe({ cancel: 'CANCELLED', decline: 'DECLINED', expiry: 'EXPIRED' }[how]);
  });
});

describe('accepting', () => {
  const lists = async () => [await call(CLIENT, 'get', '/bookings?as=client'), await call(MAKER, 'get', '/bookings?as=creator')].map((r) => r.body.data.length);

  it('answers like POST /bookings, hides the unpaid booking, and books only when the card is held', async () => {
    const { offer, booking, data } = await started();
    expect(Object.keys(data).sort()).toEqual(['booking', 'cardCents', 'clientSecret', 'creditCents', 'customerEphemeralKeySecret', 'customerId', 'promoDiscountCents', 'referralDiscountCents']);
    expect(data).toMatchObject({ cardCents: PRICE, creditCents: 0, clientSecret: 'secret', booking: { status: 'REQUESTED', paymentPending: true, offerTitle: 'Reel shoot', durationMin: 60 } });
    expect(booking).not.toHaveProperty('chatOfferId');
    expect(offerRow(offer.id).status).toBe('OPEN');
    expect(await lists()).toEqual([0, 0]);
    expect((await call(MAKER, 'get', `/bookings/${booking.id}`)).status).toBe(404);

    expect(await webhook(booking.id)).toBe(true);
    expect(offerRow(offer.id)).toMatchObject({ status: 'ACCEPTED', acceptedBookingId: booking.id });
    expect(payments(offer.id)).toHaveLength(1);
    expect(payments(offer.id)[0]).toMatchObject({ status: 'ACCEPTED', acceptClaimedAt: null });
    expect(calls('capture')).toHaveLength(1);
    expect(ledger(booking.id, 'CHARGE').map((e: any) => e.amountCents)).toEqual([PRICE]);
    await settle();
    expect(told('chat_offer.accepted')).toEqual([[MAKER, 'chat_offer.accepted', { chatOfferId: offer.id, conversationId: CONV, acceptedBookingId: booking.id }, expect.anything()]]);
    expect(told('booking.requested')).toHaveLength(0);
    expect(await lists()).toEqual([1, 1]);

    const again = await accept(offer.id);
    expect(again.body.data).toMatchObject({ clientSecret: null, booking: { id: booking.id, status: 'ACCEPTED', paymentPending: false } });
    expect(calls('capture')).toHaveLength(1);
  });

  it('two taps and two devices share one payment and charge once', async () => {
    const offer = await sent();
    const two = await Promise.all([accept(offer.id, {}, 'device-a-1'), accept(offer.id, {}, 'device-b-1')]);
    expect(two.map((r) => r.status)).toEqual([200, 200]);
    expect(new Set(two.map((r) => r.body.data.booking.id)).size).toBe(1);
    const open = payments(offer.id).filter((b: any) => b.status === 'REQUESTED');
    expect(open).toHaveLength(1);
    // Every other intent was dropped.
    for (const c of calls('createPaymentIntent')) {
      if (c.args.bookingId !== open[0].id) expect(calls('cancel').some((x) => x.args.id === `pi_${c.args.bookingId}`)).toBe(true);
    }
    await Promise.all([webhook(open[0].id), webhook(open[0].id), accept(offer.id), accept(offer.id)]);
    expect(calls('capture')).toHaveLength(1);
    expect(ledger(open[0].id, 'CHARGE')).toHaveLength(1);
    expect(h.db.booking.rows.filter((b: any) => b.status === 'ACCEPTED')).toHaveLength(1);
  });

  it('an abandoned payment closes in silence, the offer stays open and can be paid later', async () => {
    const { offer, booking } = await started();
    payments(offer.id)[0].expiresAt = inHours(-0.1);
    await settle();
    h.notify.mockClear();
    await runExpiry();
    expect(payments(offer.id)[0].status).toBe('EXPIRED');
    expect(offerRow(offer.id).status).toBe('OPEN');
    expect(h.notify).not.toHaveBeenCalled();
    const r = await accept(offer.id);
    expect(r.body.data.booking.id).not.toBe(booking.id);
    await webhook(r.body.data.booking.id);
    expect(offerRow(offer.id).acceptedBookingId).toBe(r.body.data.booking.id);
    expect(calls('capture')).toHaveLength(1);
  });

  it('a refused charge leaves the offer open and no live booking', async () => {
    const { offer, booking } = await started();
    provider.failCapture = true;
    await webhook(booking.id);
    expect(offerRow(offer.id).status).toBe('OPEN');
    expect(payments(offer.id)[0].status).toBe('EXPIRED');
    expect(ledger(booking.id, 'CHARGE')).toHaveLength(0);
    expect(calls('cancel').some((c) => c.args.id === `pi_${booking.id}`)).toBe(true);
    await settle();
    expect(told('payment.chat_offer_not_booked')).toHaveLength(1);
  });

  it('a charge with a lost answer is never released, and recovery books it once', async () => {
    const { offer, booking } = await started();
    Object.assign(provider, { failCapture: true, captureError: 'StripeConnectionError' });
    await webhook(booking.id);
    expect(offerRow(offer.id).status).toBe('OPEN');
    expect(payments(offer.id)[0].acceptClaimedAt).toBeTruthy();
    expect((await call(MAKER, 'post', `/chat-offers/${offer.id}/cancel`)).status).toBe(409);
    expect((await call(CLIENT, 'post', `/chat-offers/${offer.id}/decline`)).status).toBe(409);
    expect((await accept(offer.id)).status).toBe(409);
    expect(calls('cancel')).toHaveLength(0);
    provider.piStatus = 'succeeded'; // the money did move
    await runAcceptRecovery(inHours(0.06));
    expect(offerRow(offer.id)).toMatchObject({ status: 'ACCEPTED', acceptedBookingId: booking.id });
    expect(ledger(booking.id, 'CHARGE')).toHaveLength(1);
  });

  it.each([['cancel', 0], ['cancel', 1], ['decline', 0], ['decline', 1], ['expiry', 0], ['expiry', 1]])('paid against %s at the same moment (%i first): one winner, no money left held', async (how, first) => {
    const { offer, booking } = await started();
    const pay = () => webhook(booking.id);
    const other = how === 'expiry' ? () => runChatOfferExpiry(inHours(25)) : () => call(how === 'cancel' ? MAKER : CLIENT, 'post', `/chat-offers/${offer.id}/${how}`);
    await Promise.all((first ? [other, pay] : [pay, other]).map(async (f) => f()));
    const o = offerRow(offer.id);
    const b = payments(offer.id)[0];
    if (o.status === 'ACCEPTED') {
      expect(b.status).toBe('ACCEPTED');
      expect(calls('capture')).toHaveLength(1);
      expect(calls('cancel')).toHaveLength(0);
    } else {
      expect(o.status).not.toBe('OPEN');
      nothingHeld(offer.id);
      expect(ledger(booking.id, 'CHARGE')).toHaveLength(0);
    }
  });

  it('when the creator got another booking meanwhile, the card is let go and the offer stays', async () => {
    const { offer, booking } = await started();
    await h.db.booking.create({ data: { clientId: 'x', creatorId: 'creator-1', status: 'ACCEPTED', startsAt: inHours(48.5), durationMin: 30 } });
    await webhook(booking.id);
    nothingHeld(offer.id);
    expect(offerRow(offer.id).status).toBe('OPEN');
    expect((await accept(offer.id)).status).toBe(409);
  });

  it('paid fully with credit: booked at once, no card', async () => {
    await h.db.creditEntry.create({ data: { userId: CLIENT, amountCents: PRICE, remainingCents: PRICE, reason: 'gift' } });
    const offer = await sent();
    const r = await accept(offer.id, { useCredit: true });
    expect(r.body.data).toMatchObject({ clientSecret: null, cardCents: 0, creditCents: PRICE, booking: { status: 'ACCEPTED', paymentPending: false } });
    expect(calls('createPaymentIntent')).toHaveLength(0);
    await accept(offer.id, { useCredit: true });
    expect(h.db.creditEntry.rows.filter((e: any) => e.amountCents < 0)).toHaveLength(1);
  });

  it('remote: 402 for a client without Plus, 409 when the creator lost Plus or the switch is off', async () => {
    await plus(MAKER);
    await setRule('REMOTE_SESSIONS_ENABLED', true);
    const offer = await sent({ format: 'AUDIO' });
    const no = await accept(offer.id);
    expect(no.status).toBe(402);
    expect(no.body).toMatchObject({ upgrade: true, reason: 'remote_requires_plus' });
    await plus(CLIENT);
    await setRule('REMOTE_SESSIONS_ENABLED', false);
    expect((await accept(offer.id)).status).toBe(409);
    await setRule('REMOTE_SESSIONS_ENABLED', true);
    await h.db.subscription.deleteMany({ where: { userId: MAKER } });
    expect((await accept(offer.id)).status).toBe(409);
    await plus(MAKER);
    expect((await accept(offer.id)).body.data.booking).toMatchObject({ whereKind: 'VIDEO_CALL', format: 'AUDIO' });
    expect(calls('createPaymentIntent')).toHaveLength(1);
  });

  it('a paid offer whose last step failed is booked by the job', async () => {
    const { offer, booking } = await started();
    const real = h.db.creatorProfile.findUnique;
    const tx = h.db.$transaction;
    // The hold is saved, then the database is gone.
    h.db.$transaction = async (fn: any) => {
      const out = await tx(fn);
      h.db.creatorProfile.findUnique = async () => { throw new Error('db down'); };
      return out;
    };
    await webhook(booking.id);
    h.db.creatorProfile.findUnique = real;
    h.db.$transaction = tx;
    expect(offerRow(offer.id).status).toBe('OPEN');
    expect(await runChatOfferCompletion()).toBe(1);
    expect(await runChatOfferCompletion()).toBe(0);
    expect(offerRow(offer.id).status).toBe('ACCEPTED');
    expect(calls('capture')).toHaveLength(1);
  });

  it('works without any webhook: confirm, accept again, or the job', async () => {
    const one = await started();
    provider.piStatus = 'requires_capture';
    expect((await call('stranger', 'post', `/chat-offers/${one.offer.id}/confirm-payment`)).status).toBe(404);
    const r = await call(CLIENT, 'post', `/chat-offers/${one.offer.id}/confirm-payment`);
    expect(r.body.data).toMatchObject({ offer: { status: 'ACCEPTED', acceptedBookingId: one.booking.id }, booking: { status: 'ACCEPTED', paymentPending: false } });
    await webhook(one.booking.id);
    expect(calls('capture')).toHaveLength(1);

    provider.piStatus = 'requires_payment_method';
    const two = await started({ startsAt: inHours(60).toISOString() });
    provider.piStatus = 'requires_capture';
    expect((await accept(two.offer.id)).body.data.booking.status).toBe('ACCEPTED');

    provider.piStatus = 'requires_payment_method';
    const three = await started({ startsAt: inHours(70).toISOString() });
    provider.piStatus = 'requires_capture';
    expect(await confirmMissedPayments(inHours(0.1))).toBe(1);
    expect(offerRow(three.offer.id).status).toBe('ACCEPTED');
    expect(calls('capture')).toHaveLength(3);
  });
});

describe('normal bookings', () => {
  const book = (whereKind: string) => call(CLIENT, 'post', '/bookings', { offerId: SOURCE, startsAt: inHours(72).toISOString(), whereKind, agree: true });
  beforeEach(() => Object.assign(h.db.offer.rows[0], { id: SOURCE, kind: 'STANDARD', format: 'IN_PERSON', title: 'Photos', durationMin: 60 }));

  it('an in-person offer cannot be booked as a video call', async () => {
    const no = await book('VIDEO_CALL');
    expect(no.status).toBe(400);
    expect(no.body.message).toBe('Choose where you will meet');
    expect((await book('CREATOR_SPOT')).status).toBe(201);
  });

  it('an unpaid chat offer does not stop the client from booking', async () => {
    await started();
    const r = await book('CREATOR_SPOT');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  });
});

describe('the place of an in-person offer', () => {
  it('the client gives their address when the session is at their place, and a blocked one names the field', async () => {
    const { id } = await sent();
    const none = await accept(id, { whereKind: 'MY_LOCATION', placeText: ' ' });
    expect([none.status, none.body.code]).toEqual([400, 'PLACE_REQUIRED']);
    const contact = await accept(id, { whereKind: 'MY_LOCATION', placeText: 'mail ana@mail.com' });
    expect(contact.status).toBe(400);
    expect(contact.body.message).toContain('in the address.');
    expect(payments(id)).toHaveLength(0);
    expect((await accept(id, { whereKind: 'MY_LOCATION', placeText: '12 Ocean Drive' })).body.data.booking).toMatchObject({ whereKind: 'MY_LOCATION', placeText: '12 Ocean Drive' });
  });
});
