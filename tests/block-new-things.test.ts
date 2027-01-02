import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed, table } from './booking/fakes';

// A block, either way, stops everything that would start something new between the two. What is accepted goes on.

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/lib/plus', async (actual) => ({ ...(await actual<object>()), isPlus: vi.fn().mockResolvedValue(true) }));
vi.mock('../src/modules/Moderation/moderation.ai', () => ({ screenMessageLater: vi.fn() }));

import { clearBusinessRuleCache } from '../src/lib/businessRules';
import * as S from '../src/modules/Booking/booking.service';
import { acceptChatOffer } from '../src/modules/ChatOffer/chatOffer.accept';
import { sendChatOffer } from '../src/modules/ChatOffer/chatOffer.service';
import { DiscoveryService } from '../src/modules/Discovery/discovery.service';
import { FavoriteService } from '../src/modules/Favorite/favorite.service';
import { rsvp } from '../src/modules/Meetup/meetup.service';
import { messageAhead, startConversation } from '../src/modules/Message/message.service';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';
import { startTipPayment } from '../src/modules/Payment/payment.tips';
import { enrol } from '../src/modules/Workshop/workshop.service';

const CLIENT = 'client-1';
const MAKER = 'creator-user-1';
const DAY = '2030-01-05';
const BOTH_WAYS = [[CLIENT, MAKER], [MAKER, CLIENT]];
let provider: ReturnType<typeof makeProvider>;

const block = (from = CLIENT, to = MAKER) => h.db.block.create({ data: { blockerId: from, blockedId: to } });
const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e) => `${e.statusCode} ${e.message}`);
const calls = (name: string) => provider.calls.filter((c) => c.name === name);
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const ask = (over: object = {}) =>
  S.requestBooking(CLIENT, { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe Rio', agree: true, ...over } as any);
const book = async () => {
  const res = await ask();
  await S.confirmCardHold(`pi_${res.booking.id}`, res.cardCents);
  return res.booking.id as string;
};
const MINE = `403 You blocked Maya`;
/** The stand-in tables do not follow the creator of a booking. */
const openBetween = (n: number) => { h.db.booking.count = async () => n; };

beforeEach(async () => {
  h.db = makeDb();
  h.db.$queryRaw = vi.fn(async () => []);
  for (const t of ['favorite', 'conversation', 'subscription', 'violation', 'workshop', 'meetup']) h.db[t] = table(t, () => ({ cancelledAt: null }));
  for (const t of ['workshopEnrolment', 'meetupRsvp']) h.db[t] = table(t, () => ({ paymentStatus: 'FREE', amountCents: 0, paymentIntentId: null }));
  const seats = h.db.meetupRsvp.findUnique;
  h.db.meetupRsvp.findUnique = ({ where }: any) => seats({ where: where.meetupId_userId ?? where });
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  await seed(h.db);
  Object.assign(h.db.user.rows.find((u: any) => u.id === MAKER), { displayName: 'Maya', handle: 'maya' });
  Object.assign(h.db.user.rows.find((u: any) => u.id === CLIENT), { role: 'CLIENT', idStatus: 'VERIFIED', blueCheck: true });
});

describe.each(BOTH_WAYS)('a new request, %s blocked %s', (from, to) => {
  it.each([
    ['scheduled, also book again', {}],
    ['now, also ask up to 3', { kind: 'NOW', startsAt: undefined }],
    ['remote', { whereKind: undefined, placeText: undefined }],
  ])('%s: clear to who blocked, as for an unknown service to the other, and no hold was made', async (name, over) => {
    if (name === 'remote') h.db.offer.rows[0].format = 'VIDEO';
    await block(from, to);
    const unknown = await answer(ask({ ...over, offerId: 'nobody' }));
    expect(unknown).toMatch(/^404/);
    expect(await answer(ask(over))).toBe(from === CLIENT ? MINE : unknown);
    expect(provider.calls).toEqual([]);
    expect(h.db.booking.rows).toHaveLength(0);
  });
});

describe('a request that was open when the block happened', () => {
  it.each(BOTH_WAYS)('%s blocked %s: accepting is refused in plain words and nothing is charged', async (from, to) => {
    const id = await book();
    await block(from, to);
    const said = await answer(S.accept(MAKER, id));
    expect(said).toMatch(/^409 .*decline/i);
    expect(said).not.toMatch(/block/i);
    expect(calls('capture')).toHaveLength(0);
    expect(row(id)).toMatchObject({ status: 'REQUESTED' });
    expect(row(id).acceptClaimedAt ?? null).toBeNull();
  });

  it('the creator can decline and the client can cancel; the hold is let go', async () => {
    const first = await book();
    await block();
    await S.decline(MAKER, first);
    expect(row(first).status).toBe('DECLINED');
    h.db.block.rows.length = 0;
    const second = await book();
    await block(MAKER, CLIENT);
    await S.cancelByClient(CLIENT, second);
    expect(row(second).status).toBe('CANCELLED_BY_CLIENT');
    expect(calls('cancel').map((c) => c.args.id)).toEqual([`pi_${first}`, `pi_${second}`]);
    expect(calls('capture')).toHaveLength(0);
  });

  it('an unpaid request gets no new payment sheet', async () => {
    const { booking } = await ask();
    expect((await S.getPaymentSecret(CLIENT, booking.id)).clientSecret).toBeTruthy();
    await block(MAKER, CLIENT);
    expect(await answer(S.getPaymentSecret(CLIENT, booking.id))).toBe('409 No card payment is waiting for this booking');
  });

  it('an accepted booking goes on', async () => {
    const id = await book();
    await S.accept(MAKER, id);
    await block(MAKER, CLIENT);
    await S.onTheWay(MAKER, id);
    expect(row(id).status).toBe('ON_THE_WAY');
  });
});

describe.each(BOTH_WAYS)('chat and lists, %s blocked %s', (from, to) => {
  it('starting a chat and writing ahead: clear to who blocked, as for an unknown creator to the other', async () => {
    await block(from, to);
    for (const start of [(id: string) => startConversation(CLIENT, id), (id: string) => messageAhead(CLIENT, id, 'Hello')]) {
      const unknown = await answer(start('nobody'));
      expect(unknown).toMatch(/^404/);
      expect(await answer(start('creator-1'))).toBe(from === CLIENT ? MINE : unknown);
    }
    expect(h.db.conversation.rows).toHaveLength(0);
  });

  it('a chat offer cannot be sent, nor accepted: no hold was made', async () => {
    await h.db.conversation.create({ data: { id: 'conv', clientId: CLIENT, creatorId: 'creator-1' } });
    await h.db.chatOffer.create({
      data: { id: 'co', conversationId: 'conv', clientId: CLIENT, creatorId: 'creator-1', status: 'OPEN', title: 'Reel', details: 'Park', durationMin: 60, format: 'IN_PERSON', priceCents: 4000, startsAt: inHours(48), expiresAt: inHours(24) },
    });
    await block(from, to);
    const input = (conversationId: string) => ({ conversationId, title: 'Reel', details: 'Park', durationMin: 60, format: 'IN_PERSON', priceCents: 4000, startsAt: inHours(72).toISOString(), expiresIn: 'H24' }) as any;
    expect(await answer(sendChatOffer(MAKER, input('conv')))).toBe(await answer(sendChatOffer(MAKER, input('nobody'))));
    expect(h.db.chatOffer.rows).toHaveLength(1);
    expect(await answer(acceptChatOffer(CLIENT, 'co', {} as any))).toBe('409 This offer is not available right now');
    expect(provider.calls).toEqual([]);
    expect(h.db.booking.rows).toHaveLength(0);
  });

  it('saving a creator: as for an unknown one', async () => {
    h.db.favorite.upsert = ({ create }: any) => h.db.favorite.create({ data: create });
    await block(from, to);
    expect(await answer(FavoriteService.add(CLIENT, 'creator-1'))).toBe(await answer(FavoriteService.add(CLIENT, 'nobody')));
    expect(h.db.favorite.rows).toHaveLength(0);
    h.db.block.rows.length = 0;
    expect(await answer(FavoriteService.add(CLIENT, 'creator-1'))).toBe('ok');
  });

  it('free times: 404, but still there to move an accepted booking', async () => {
    h.db.creatorProfile.findFirst = async ({ where }: any) => (where.userId === MAKER ? { id: 'creator-1', availability: null, vacationUntil: null } : null);
    const times = (who: string, creator = MAKER) => answer(DiscoveryService.getAvailability(creator, DAY, new Date(), who));
    await block(from, to);
    openBetween(0);
    expect(await times(CLIENT)).toBe(await times(CLIENT, 'nobody'));
    expect(await times('someone-else')).toBe('ok');
    openBetween(1);
    expect(await times(CLIENT)).toBe('ok');
  });

  it('a tip: refused with nothing open, and no payment was made', async () => {
    await h.db.booking.create({ data: { id: 'b1', clientId: CLIENT, creatorId: 'creator-1', status: 'RELEASED', currency: 'usd' } });
    const review = { bookingId: 'b1', authorId: CLIENT, tipCents: 500, tipPaymentIntentId: null };
    h.db.review.findUnique = async () => review;
    h.db.review.update = async () => review;
    await block(from, to);
    openBetween(0);
    expect(await answer(startTipPayment(CLIENT, 'b1'))).toBe(await answer(startTipPayment(CLIENT, 'nobody')));
    expect(provider.calls).toEqual([]);
    openBetween(1);
    expect(await answer(startTipPayment(CLIENT, 'b1'))).toBe('ok');
  });

  it.each(['workshop', 'meetup'] as const)('a %s of the other: no new, returned or unpaid seat; a seat they have stays', async (kind) => {
    const seats = h.db[kind === 'workshop' ? 'workshopEnrolment' : 'meetupRsvp'];
    const join = (id: string) => answer(kind === 'workshop' ? enrol(CLIENT, id) : rsvp(CLIENT, id));
    for (const [id, priceCents] of [['free', 0], ['paid', 2000]] as const) {
      await h.db[kind].create({ data: { id, hostId: MAKER, title: 'Light', approved: true, startsAt: inHours(72), seats: 5, capacity: 5, priceCents } });
    }
    await block(from, to);
    const unknown = await join('nobody');
    expect(unknown).toMatch(/^404/);
    expect(await join('free')).toBe(unknown);
    expect(await join('paid')).toBe(unknown);
    expect(seats.rows).toHaveLength(0);
    await seats.create({ data: { [`${kind}Id`]: 'paid', userId: CLIENT, amountCents: 2000, paymentIntentId: 'pi_old', paymentStatus: 'REFUNDED' } });
    expect(await join('paid')).toBe(unknown);
    seats.rows[0].paymentStatus = 'PENDING';
    expect(await join('paid')).toBe(unknown);
    expect(provider.calls).toEqual([]);
    seats.rows[0].paymentStatus = 'PAID';
    expect(await join('paid')).toBe('ok');
  });
});

describe('the page of a blocked creator', () => {
  const open = (id: string) => DiscoveryService.getCreator(CLIENT, id).then(() => null, (e) => ({ status: e.statusCode, message: e.message, code: e.code, data: e.data }));
  const unknown = { status: 404, message: 'Creator not found', code: undefined, data: undefined };

  beforeEach(() => h.db.businessRule.create({ data: { key: 'FREE_MAX_RADIUS_MI', value: 30 } }));

  it.each([0, 1])('with %i accepted bookings open, who blocked reads so and can unblock', async (n) => {
    await block(CLIENT, MAKER);
    openBetween(n);
    expect(await open(MAKER)).toEqual({ status: 403, message: 'You blocked Maya', code: 'YOU_BLOCKED', data: { userId: MAKER, name: 'Maya' } });
  });

  it('a block by the other one is never given away', async () => {
    await block(MAKER, CLIENT);
    openBetween(0);
    expect(await open(MAKER)).toEqual(unknown);
  });

  it('a person who deleted their account stays unknown', async () => {
    await block(CLIENT, MAKER);
    openBetween(0);
    h.db.user.rows.find((u: any) => u.id === MAKER).deletedAt = new Date();
    expect(await open(MAKER)).toEqual(unknown);
  });
});
