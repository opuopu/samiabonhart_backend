import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, makeProvider, seed, table, inHours } from './booking/fakes';

// An open chat follows its booking; notices name the sender and go away with reading.

const h = vi.hoisted(() => ({ db: null as any, emit: vi.fn(), notify: vi.fn() }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: (...a: unknown[]) => h.notify(...a) }));
vi.mock('../src/lib/plus', async (actual) => ({ ...(await actual<object>()), isPlus: vi.fn().mockResolvedValue(true) }));
vi.mock('../src/modules/Moderation/moderation.ai', () => ({ screenMessageLater: vi.fn() }));
vi.mock('../src/realtime/io', async (actual) => ({ ...(await actual<object>()), emitToRoom: (...a: unknown[]) => h.emit(...a) }));

import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { checkContact } from '../src/lib/contactBlocker';
import * as S from '../src/modules/Booking/booking.service';
import * as M from '../src/modules/Message/message.service';
import { quickRepliesFor } from '../src/modules/Message/message.quickReplies';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';
import { handleStripeEvent } from '../src/modules/Payment/payment.service';

const CLIENT = 'client-1';
const MAKER = 'creator-user-1';
const sent = (event: string) => h.emit.mock.calls.filter((c) => c[1] === event);
const statuses = () => sent('thread:status').map((c) => [c[0], c[2]]);
const settle = () => new Promise((r) => setTimeout(r, 20));
const at = (path: string, id: string) => ({ path: [path], equals: id });
let provider: ReturnType<typeof makeProvider>;

beforeEach(async () => {
  h.emit.mockReset();
  h.notify.mockReset().mockResolvedValue(null);
  h.db = makeDb();
  h.db.notification = table('notification', () => ({ readAt: null }));
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  await seed(h.db);
});

describe('thread:status', () => {
  const book = async () => {
    const res = await S.requestBooking(CLIENT, { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true } as any);
    await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
    return res.booking.id as string;
  };
  const event = (bookingId: string, status: string) => [`thread:${bookingId}`, { bookingId, status }];

  it('accepted, then cancelled: one event each, to the thread room only', async () => {
    const id = await book();
    expect(statuses()).toEqual([]);
    await S.accept(MAKER, id);
    expect(statuses()).toEqual([event(id, 'ACCEPTED')]);
    await S.cancelByClient(CLIENT, id);
    expect(statuses()).toEqual([event(id, 'ACCEPTED'), event(id, 'CANCELLED_BY_CLIENT')]);
  });

  it('declined', async () => {
    const id = await book();
    await expect(S.decline('stranger', id)).rejects.toBeTruthy();
    expect(statuses()).toEqual([]);
    await S.decline(MAKER, id);
    expect(statuses()).toEqual([event(id, 'DECLINED')]);
  });

  it('finished', async () => {
    const id = await book();
    await S.accept(MAKER, id);
    Object.assign(h.db.booking.rows.find((b: any) => b.id === id), { status: 'DELIVERED', deliveredAt: new Date() });
    h.emit.mockClear();
    await S.approve(CLIENT, id);
    expect(statuses()).toEqual([event(id, 'RELEASED')]);
  });

  it('a chargeback pauses the booking: told once, also when Stripe repeats itself', async () => {
    const id = await book();
    await S.accept(MAKER, id);
    Object.assign(h.db.booking.rows.find((b: any) => b.id === id), { status: 'DELIVERED', deliveredAt: new Date() });
    h.emit.mockClear();
    const event1 = { id: 'evt_1', type: 'charge.dispute.created', data: { object: { id: 'dp_1', payment_intent: `pi_${id}`, amount: 6000, currency: 'usd' } } };
    await handleStripeEvent(event1 as any);
    await handleStripeEvent(event1 as any);
    expect(statuses()).toEqual([event(id, 'DISPUTED')]);
  });

  it('a change that is rolled back sends nothing', async () => {
    const id = await book();
    await S.accept(MAKER, id);
    h.emit.mockClear();
    provider.refund = async () => { throw new Error('stripe unavailable'); };
    await expect(S.cancelByCreator(MAKER, id)).rejects.toThrow('stripe');
    expect(h.db.booking.rows.find((b: any) => b.id === id).status).toBe('ACCEPTED');
    expect(statuses()).toEqual([]);
  });
});

describe('booking:updated', () => {
  const told = () => sent('booking:updated').map((c) => [c[0], c[2]]);
  const ask = () => S.requestBooking(CLIENT, { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true } as any);

  it('an approval reaches both people on any page, with no more than the id', async () => {
    const res = await ask();
    const id = res.booking.id as string;
    await S.confirmCardHold(`pi_${id}`, res.cardCents);
    await S.accept(MAKER, id);
    Object.assign(h.db.booking.rows.find((b: any) => b.id === id), { status: 'DELIVERED', deliveredAt: new Date() });
    await settle();
    h.emit.mockClear();
    await S.approve(CLIENT, id);
    await settle();
    expect(told()).toEqual([[`user:${CLIENT}`, { bookingId: id }], [`user:${MAKER}`, { bookingId: id }]]);
  });

  it('the creator hears nothing of a request whose card was never held', async () => {
    const id = (await ask()).booking.id as string;
    h.emit.mockClear();
    await S.cancelByClient(CLIENT, id);
    await settle();
    expect(told()).toEqual([[`user:${CLIENT}`, { bookingId: id }]]);
  });
});

describe('chat notices', () => {
  const user = (id: string, displayName: string | null) => ({ id, displayName, handle: `${id}_h`, avatarUrl: null, creator: null });
  const sides = { clientId: CLIENT, client: user(CLIENT, 'Ana Lopez'), creator: { userId: MAKER, user: { ...user(MAKER, null), creator: { displayName: 'Maya Films' } } } };
  beforeEach(() => {
    h.db.booking.findUnique = async ({ where }: any) => ({ id: where.id, status: 'ACCEPTED', offerTitle: 'Reel', format: 'IN_PERSON', deliveryDueAt: null, ...sides });
    h.db.conversation = { findUnique: async ({ where }: any) => ({ id: where.id, creatorId: 'cp', bookingId: null, ...sides }) };
  });
  const notice = (id: string, userId: string, over: object = {}) => h.db.notification.create({ data: { id, userId, type: 'chat.message', payload: { bookingId: 'b1' }, ...over } });
  const unread = () => h.db.notification.rows.filter((n: any) => !n.readAt).map((n: any) => n.id);

  it('the title is the name of the sender, in both kinds of chat', async () => {
    await M.sendMessage('b1', CLIENT, 'Hello');
    await M.sendMessage('b1', MAKER, 'Hi');
    await M.sendConversationMessage('c1', CLIENT, 'Hello again');
    expect(h.notify.mock.calls.map((c) => [c[0], c[3].title])).toEqual([[MAKER, 'Ana Lopez'], [CLIENT, 'Maya Films'], [MAKER, 'Ana Lopez']]);
  });

  it('a stranger reads nothing', async () => {
    await notice('n1', CLIENT);
    await expect(M.markThreadRead('b1', 'stranger')).rejects.toMatchObject({ statusCode: 403 });
    await expect(M.markConversationRead('c1', 'stranger')).rejects.toMatchObject({ statusCode: 403 });
    expect(unread()).toEqual(['n1']);
  });

  it('reading a chat reads only my notices of that chat, and the new count goes to my room', async () => {
    const real = h.db.notification.updateMany;
    // The stand-in does not know JSON paths.
    h.db.notification.updateMany = vi.fn(async ({ where: { payload, ...where }, data }: any) => {
      const ids = h.db.notification.rows.filter((n: any) => n.payload[payload.path[0]] === payload.equals).map((n: any) => n.id);
      return real({ where: { ...where, id: { in: ids } }, data });
    });
    await notice('mine', CLIENT);
    await notice('other-chat', CLIENT, { payload: { bookingId: 'b2' } });
    await notice('other-kind', CLIENT, { type: 'booking.accepted' });
    await notice('theirs', MAKER);
    await notice('talk', CLIENT, { payload: { conversationId: 'c1' } });
    await M.markThreadRead('b1', CLIENT);
    expect(unread()).toEqual(['other-chat', 'other-kind', 'theirs', 'talk']);
    expect(sent('notification:read')).toEqual([[`user:${CLIENT}`, 'notification:read', { bookingId: 'b1', unread: 3 }]]);
    await M.markConversationRead('c1', CLIENT);
    expect(unread()).toEqual(['other-chat', 'other-kind', 'theirs']);
    expect(h.db.notification.updateMany.mock.calls.map((c: any) => c[0].where.payload)).toEqual([at('bookingId', 'b1'), at('conversationId', 'c1')]);
    await M.markThreadRead('b1', CLIENT);
    expect(sent('notification:read')).toHaveLength(2); // nothing new to tell
  });

  it('a notice saved after the message was read does not stay unread', async () => {
    h.notify.mockImplementation(async (userId: string, type: string, payload: any) => {
      h.db.message.rows.find((m: any) => m.id === payload.messageId).readAt = new Date();
      return h.db.notification.create({ data: { userId, type, payload } });
    });
    await M.sendMessage('b1', CLIENT, 'Hello');
    await settle();
    expect(unread()).toEqual([]);
  });

  it('a chat is still read when the notices cannot be', async () => {
    h.db.notification.updateMany = async () => { throw new Error('down'); };
    await expect(M.markThreadRead('b1', CLIENT)).resolves.toMatchObject({ readAt: expect.any(Date) });
  });
});

describe('quick replies', () => {
  const all = ['REQUESTED', 'ACCEPTED', 'ON_THE_WAY', 'STARTED', 'DELIVERED', 'CHANGES_REQUESTED', 'DISPUTED', 'RELEASED', 'DECLINED', 'EXPIRED', 'CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR', 'REFUNDED', 'TAKEN'] as const;
  const of = (status: (typeof all)[number], isClient = true, over: object = {}) => quickRepliesFor({ status, format: 'IN_PERSON', deliveryDueAt: new Date(), ...over }, isClient);

  it('"On my way" only from accepted until the session starts, and never for a call', () => {
    for (const side of [true, false]) expect(all.filter((s) => of(s, side).includes('On my way'))).toEqual(['ACCEPTED', 'ON_THE_WAY']);
    expect(of('ACCEPTED', true, { format: 'VIDEO' })).not.toContain('On my way');
  });

  it('none before the answer, in a dispute or after the end', () => {
    for (const side of [true, false]) expect(all.filter((s) => of(s, side).length > 0)).toEqual(['ACCEPTED', 'ON_THE_WAY', 'STARTED', 'DELIVERED', 'CHANGES_REQUESTED']);
  });

  it('after the start each side has its own; nothing about a delivery when none is due', () => {
    expect(of('STARTED', true)).not.toEqual(of('STARTED', false));
    expect(of('STARTED', true, { deliveryDueAt: null })).toEqual(['Thank you!']);
  });

  it('the contact blocker lets every one of them through', () => {
    for (const s of all) for (const side of [true, false]) for (const f of ['IN_PERSON', 'VIDEO']) for (const text of of(s, side, { format: f })) expect(checkContact(text).blocked, text).toBe(false);
  });
});
