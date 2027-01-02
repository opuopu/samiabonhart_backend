import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

// What a stranger gets about other people: fixed fields only.

const h = vi.hoisted(() => ({ db: null as any, hidden: new Set<string>() }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn().mockResolvedValue(true) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/lib/businessRules', () => ({ getBusinessRule: vi.fn(async () => 7) }));
vi.mock('../src/modules/ProfileView/profileView.service', () => ({ ProfileViewService: { record: vi.fn() } }));
vi.mock('../src/modules/Moderation/moderation.service', async (actual) => ({
  ...(await actual<object>()),
  hiddenUrls: async () => h.hidden,
  visibleOnly: async (rows: any[], of: (r: any) => string) => rows.filter((r) => !h.hidden.has(of(r))),
}));

import { BlockService } from '../src/modules/Block/block.service';
import { DiscoveryService, eligible } from '../src/modules/Discovery/discovery.service';
import { attendeesFor } from '../src/modules/Meetup/meetup.attendees';
import { MeetupChatService } from '../src/modules/MeetupChat/meetupChat.service';
import { OfferService } from '../src/modules/Offer/offer.service';
import { PortfolioService } from '../src/modules/Portfolio/portfolio.service';
import { ProfileService } from '../src/modules/Profile/profile.service';
import { ProfileViewService } from '../src/modules/ProfileView/profileView.service';
import { ReviewService } from '../src/modules/Review/review.service';

const LIVE = { status: 'APPROVED', idStatus: 'VERIFIED', payoutReady: true, marketOpen: true };
const person = (id: string, over: object = {}) => ({ id, displayName: `${id} Stone`, handle: `${id}_h`, avatarUrl: `${id}.jpg`, privateBrowsing: false, deletedAt: null, creator: null, email: `${id}@x.io`, phone: '+15550001111', ...over });
const review = (id: string, author: any) => ({
  id, bookingId: 'booking-1', authorId: author.id, subjectId: 'maker', rating: 5, chips: ['On time'], text: 'Great', reply: 'Thanks', createdAt: new Date(),
  tipCents: 700, tipPaymentIntentId: 'pi_secret', tipStartedAt: new Date(), author, booking: { creatorId: 'cp' }, subject: { creator: { id: 'cp' } },
});
const PAGE = { skip: 0, limit: 20 };
const SECRET = /pi_secret|booking-1|tip|payment|@x\.io|555000|subjectId/i;

beforeEach(async () => {
  h.hidden.clear();
  h.db = makeDb();
  h.db.portfolioItem = table('portfolioItem');
  h.db.report = table('report');
  await h.db.creatorProfile.create({ data: { id: 'cp', userId: 'maker', ...LIVE } });
});

describe('reviews of a creator', () => {
  const list = async (viewer: string) => (await ReviewService.listForCreator(viewer, 'cp', PAGE)).rows as any[];

  it('a stranger gets what a reader needs and nothing of the tip, the booking or the ids', async () => {
    h.db.review.findMany = vi.fn(async () => [review('r1', person('ana'))]);
    const [r] = await list('stranger');
    expect(Object.keys(r).sort()).toEqual(['author', 'chips', 'createdAt', 'id', 'mine', 'rating', 'reply', 'reportedByMe', 'text']);
    expect(r.author).toEqual({ displayName: 'ana Stone', handle: 'ana_h', avatarUrl: 'ana.jpg' });
    expect(JSON.stringify(r)).not.toMatch(SECRET);
    expect(JSON.stringify(h.db.review.findMany.mock.calls[0][0].select)).not.toMatch(/tip|bookingId|subject/);
    expect(JSON.stringify(await list('maker'))).not.toMatch(SECRET); // the creator too
  });

  it('only the author finds their own id, so the app hides "Report"', async () => {
    h.db.review.findMany = async () => [review('r1', person('ana', { privateBrowsing: true })), review('r2', person('ben'))];
    const [own, other] = await list('ana');
    expect(own).toMatchObject({ mine: true, authorId: 'ana', author: { handle: 'ana_h' } });
    expect(other.mine).toBe(false);
    expect(other).not.toHaveProperty('authorId');
  });

  it('private browsing, a deleted account and a hidden photo', async () => {
    h.hidden.add('cleo.jpg');
    h.db.review.findMany = async () => [
      review('r1', person('ana', { privateBrowsing: true })), review('r2', person('ben', { deletedAt: new Date(), handle: 'deleted_ben' })),
      review('r3', person('cleo')), review('r4', person('dan', { privateBrowsing: true, displayName: null })),
    ];
    expect((await list('stranger')).map((r) => r.author)).toEqual([
      { displayName: 'ana', handle: null, avatarUrl: 'ana.jpg' }, { displayName: 'Deleted user', handle: null, avatarUrl: null },
      { displayName: 'cleo Stone', handle: 'cleo_h', avatarUrl: null }, { displayName: 'Member', handle: null, avatarUrl: 'dan.jpg' },
    ]);
  });

  it('reportedByMe is about the reader only, with one query for the list', async () => {
    h.db.review.findMany = async () => [review('r1', person('ana')), review('r2', person('ben'))];
    await h.db.report.create({ data: { reporterId: 'stranger', reviewId: 'r1', reviewKey: 'stranger:r1', status: 'DISMISSED' } });
    const asked = vi.spyOn(h.db.report, 'findMany');
    expect((await list('stranger')).map((r) => r.reportedByMe)).toEqual([true, false]);
    expect(asked).toHaveBeenCalledTimes(1);
    expect((await list('ben')).map((r) => r.reportedByMe)).toEqual([false, false]);
  });

  it('a creator who is not live shows them to nobody else', async () => {
    h.db.review.findMany = async () => [review('r1', person('ana'))];
    h.db.creatorProfile.rows[0].marketOpen = false;
    expect(await list('stranger')).toEqual([]);
    expect(await list('maker')).toHaveLength(1);
    await expect(ReviewService.listForCreator('stranger', 'nobody', PAGE)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('the answer to a reply does not carry the tip either', async () => {
    await h.db.review.create({ data: review('r1', person('ana')) });
    await expect(ReviewService.reply('stranger', 'r1', 'Hello')).rejects.toMatchObject({ statusCode: 403 });
    const out = await ReviewService.reply('maker', 'r1', 'Come again');
    expect(out).toMatchObject({ id: 'r1', reply: 'Come again' });
    expect(JSON.stringify(out)).not.toMatch(SECRET);
  });
});

describe('the creator page', () => {
  const offer = { id: 'o1', creatorId: 'cp', kind: 'STANDARD', title: 'Reel', description: null, format: 'IN_PERSON', mode: 'FILM', goals: [], durationMin: 60, priceCents: 5000, currency: 'usd', active: true, hiddenAt: null, hiddenReason: null, createdAt: new Date() };
  const OFFER_KEYS = ['currency', 'description', 'durationMin', 'format', 'goals', 'id', 'kind', 'locked', 'mode', 'priceCents', 'title'];
  beforeEach(async () => {
    h.db.offer.findMany = async () => [offer];
    await h.db.portfolioItem.create({ data: { id: 'p1', creatorId: 'cp', mediaUrl: 'a.jpg', kind: 'IMAGE', sort: 0 } });
    await h.db.portfolioItem.create({ data: { id: 'p2', creatorId: 'cp', mediaUrl: 'flagged.jpg', kind: 'IMAGE', sort: 1 } });
    h.hidden.add('flagged.jpg');
  });

  it('offers and portfolio are fixed lists', async () => {
    expect(Object.keys((await OfferService.listForCreator('stranger', 'cp'))[0]).sort()).toEqual(OFFER_KEYS);
    expect(await PortfolioService.listForCreator('stranger', 'cp')).toEqual([{ id: 'p1', mediaUrl: 'a.jpg', kind: 'IMAGE' }]);
  });

  it('a profile by handle: no weekly hours, no states, no flagged files', async () => {
    const creator = { id: 'cp', displayName: 'Maya', online: false, availableUntil: null, ...LIVE, offers: [offer] };
    h.db.user.findUnique = vi.fn(async () => ({ id: 'maker', handle: 'maya', displayName: 'Maya', avatarUrl: 'flagged.jpg', coverUrl: null, bio: '', homeCity: 'Miami', blueCheck: true, deletedAt: null, suspendedAt: null, mapVisibility: 'EVERYONE', creator }));
    const out: any = await ProfileService.getPublicByHandle('stranger', 'maya');
    expect(out).toMatchObject({ id: 'maker', handle: 'maya', avatarUrl: null });
    expect(out.creator.portfolio).toEqual([{ id: 'p1', mediaUrl: 'a.jpg', kind: 'IMAGE' }]);
    expect(Object.keys(out.creator.offers[0]).sort()).toEqual(OFFER_KEYS);
    for (const k of ['status', 'idStatus', 'payoutReady', 'marketOpen', 'availableUntil', 'availability']) expect(out.creator).not.toHaveProperty(k);
    const asked = (h.db.user.findUnique.mock.calls[0] as any)[0].select;
    for (const k of ['email', 'phone', 'lat', 'lng', 'placeName']) expect(asked).not.toHaveProperty(k);
    expect(asked.creator.select).not.toHaveProperty('availability');
  });
});

describe('blocked, either way', () => {
  const pages: Record<string, (viewer: string, known?: boolean) => Promise<unknown>> = {
    profile: (v, known = true) => ProfileService.getPublicByHandle(v, known ? 'maya' : 'nobody'),
    creator: (v, known = true) => DiscoveryService.getCreator(v, known ? 'maker' : 'nobody'),
    reviews: (v, known = true) => ReviewService.listForCreator(v, known ? 'cp' : 'nobody', PAGE),
    offers: (v, known = true) => OfferService.listForCreator(v, known ? 'cp' : 'nobody'),
    portfolio: (v, known = true) => PortfolioService.listForCreator(v, known ? 'cp' : 'nobody'),
  };
  const answer = (p: Promise<unknown>) => p.then(() => 'shown', (e) => `${e.statusCode} ${e.message}`);
  const block = (blockerId: string, blockedId: string) => h.db.block.create({ data: { blockerId, blockedId } });
  const book = (over: object) => h.db.booking.create({ data: { clientId: 'ana', creatorId: 'cp', creator: { userId: 'maker' }, ...over } });
  beforeEach(() => {
    const creator = { id: 'cp', displayName: 'Maya', online: false, availableUntil: null, ratingSum: 0, ratingCount: 0, genres: [], ...LIVE, offers: [] };
    const row = { ...person('maker'), handle: 'maya', coverUrl: null, suspendedAt: null, lat: null, lng: null, mapVisibility: 'EVERYONE', creator };
    h.db.user.findUnique = async ({ where }: any) => (where.handle === 'maya' ? row : null);
    h.db.user.findFirst = async ({ where }: any) => (where.id === 'maker' ? row : null);
    // The stand-in tables do not follow the creator of a booking.
    h.db.booking.count = async ({ where: { OR, status, acceptedAt } }: any) =>
      h.db.booking.rows.filter((b: any) => OR.some((o: any) => o.clientId === b.clientId && o.creator.userId === b.creator.userId) && !status.notIn.includes(b.status) && acceptedAt && b.acceptedAt).length;
  });

  it.each(Object.keys(pages))('%s: the same answer as for an unknown person; others and the person see it as before', async (name) => {
    const page = pages[name];
    await block('maker', 'ana');
    await block('ben', 'maker');
    const unknown = await answer(page('ana', false));
    expect(unknown).toMatch(/^404/);
    expect(await answer(page('ana'))).toBe(unknown);
    expect(await answer(page('ben'))).toBe(unknown);
    expect(await answer(page('cleo'))).toBe('shown');
    expect(await answer(page('maker'))).toBe('shown');
  });

  it.each(Object.keys(pages))('%s: shown while an accepted booking is open, not for a request or a finished one', async (name) => {
    await block('maker', 'ana');
    await book({ status: 'REQUESTED', acceptedAt: null });
    await book({ status: 'RELEASED', acceptedAt: new Date() });
    expect(await answer(pages[name]('ana'))).toMatch(/^404/);
    await book({ status: 'DELIVERED', acceptedAt: new Date() });
    expect(await answer(pages[name]('ana'))).toBe('shown');
  });

  it('no profile view is counted for a blocked person', async () => {
    vi.mocked(ProfileViewService.record).mockClear();
    await block('maker', 'ana');
    await answer(pages.profile('ana'));
    expect(ProfileViewService.record).not.toHaveBeenCalled();
  });

  it('search, map, home and remote share one filter that leaves out both directions', () => {
    const sql = eligible('ana').map((s) => s.strings.join('?')).join(' ');
    expect(sql).toMatch(/NOT EXISTS \(SELECT 1 FROM "blocks" b WHERE \(b."blockerId" = \? AND b."blockedId" = u."id"\) OR \(b."blockerId" = u."id" AND b."blockedId" = \?\)\)/);
  });

  it('my list of blocked people stays, and only mine', async () => {
    await block('ana', 'maker');
    await block('maker', 'ben');
    expect((await BlockService.list('ana')).map((b) => b.blockedId)).toEqual(['maker']);
  });
});

describe('people at a meetup', () => {
  const eve = person('eve', { privateBrowsing: true });
  const gone = person('gus', { deletedAt: new Date() });

  it('a private person has a stand-in id that leads nowhere; a deleted one has no name or photo', async () => {
    const [a, b, c] = await attendeesFor('me', 'm1', [eve, gone, person('dan', { privateBrowsing: true, displayName: null })] as any, new Set());
    expect(a).toMatchObject({ displayName: 'eve', firstName: 'eve', handle: null, photoUrl: 'eve.jpg' });
    expect(a.userId).toMatch(/^p_[0-9a-f]{32}$/);
    expect((await attendeesFor('me', 'm2', [eve] as any, new Set()))[0].userId).not.toBe(a.userId);
    expect(b).toMatchObject({ displayName: 'Deleted user', handle: null, avatarUrl: null, photoUrl: null });
    expect(c).toMatchObject({ displayName: 'Member', firstName: 'Member' });
    expect(JSON.stringify([a, b, c])).not.toMatch(/@x\.io|eve_h|dan_h|Stone/);
  });

  it('the circle chat shows them the same way, and each person still knows their own lines', async () => {
    await h.db.meetup.create({ data: { id: 'm1', hostId: 'host', startsAt: new Date(), approved: true } });
    const rows = [{ id: 'x1', senderId: 'eve', body: 'Hi', createdAt: new Date(), sender: eve }, { id: 'x2', senderId: 'ann', body: 'Hello', createdAt: new Date(), sender: person('ann') }];
    h.db.meetupChatMessage = { findMany: async () => rows };
    h.db.meetupRsvp.findUnique = async ({ where }: any) => (where.meetupId_userId.userId === 'eve' ? { paymentStatus: 'FREE' } : null);
    await expect(MeetupChatService.listChat('m1', 'stranger')).rejects.toMatchObject({ statusCode: 403 });
    const [first, second] = (await MeetupChatService.listChat('m1', 'host')).messages;
    expect(first).toMatchObject({ senderId: expect.stringMatching(/^p_/), sender: { displayName: 'eve', handle: null } });
    expect(second).toMatchObject({ senderId: 'ann', sender: { displayName: 'ann Stone', handle: 'ann_h' } });
    expect((await MeetupChatService.listChat('m1', 'eve')).messages[0]).toMatchObject({ senderId: 'eve', sender: { displayName: 'eve Stone' } });
  });
});
