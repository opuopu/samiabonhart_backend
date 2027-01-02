import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/modules/Trusted/trusted.service', async (actual) => ({ ...(await actual<object>()), refreshTrusted: vi.fn() }));
vi.mock('../src/modules/AiTools/aiTools.service', () => ({ classifyReportLater: vi.fn() }));

import { ProfileService } from '../src/modules/Profile/profile.service';
import { ReportService } from '../src/modules/Report/report.service';
import { ReviewService } from '../src/modules/Review/review.service';

const report = (me: string, reviewId: string) => ReportService.create(me, { reviewId, reason: 'FAKE_OR_ABUSIVE_REVIEW' });
const booking = { creator: { userId: 'maker' } };

beforeEach(async () => {
  h.db = makeDb();
  h.db.report = table('report', () => ({ status: 'OPEN' }));
  for (const id of ['client', 'maker', 'other']) await h.db.user.create({ data: { id, displayName: id, handle: id } });
  await h.db.creatorProfile.create({ data: { id: 'cp', userId: 'maker', ratingSum: 0, ratingCount: 0 } });
  await h.db.booking.create({ data: { id: 'b1', clientId: 'client', creatorId: 'cp', status: 'RELEASED' } });
  await h.db.review.create({ data: { id: 'about-maker', bookingId: 'b1', authorId: 'client', subjectId: 'maker', booking } });
  await h.db.review.create({ data: { id: 'about-client', bookingId: 'b0', authorId: 'maker', subjectId: 'client', booking } });
});

describe('reporting a review', () => {
  it('a review of a creator: anyone but its author', async () => {
    expect(await report('other', 'about-maker')).toMatchObject({ targetUserId: 'client', reviewId: 'about-maker' });
    expect(await report('maker', 'about-maker')).toMatchObject({ reporterId: 'maker' });
    await expect(report('client', 'about-maker')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('a review of a client: only that client, for others it does not exist', async () => {
    expect(await report('client', 'about-client')).toMatchObject({ targetUserId: 'maker' });
    await expect(report('other', 'about-client')).rejects.toMatchObject({ statusCode: 404 });
    await expect(report('maker', 'about-client')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('once per person, also after the team closed it', async () => {
    const first = await report('other', 'about-maker');
    h.db.report.rows[0].status = 'DISMISSED';
    expect((await report('other', 'about-maker')).id).toBe(first.id);
    await report('maker', 'about-maker');
    expect(h.db.report.rows).toHaveLength(2);
  });

  it('twice at the same moment gives one report', async () => {
    const { create, findFirst } = h.db.report;
    h.db.report.findFirst = vi.fn(findFirst).mockResolvedValueOnce(null);
    h.db.report.create = async (a: any) => {
      await create(a);
      throw Object.assign(new Error('Unique constraint'), { code: 'P2002' });
    };
    expect(await report('other', 'about-maker')).toMatchObject({ reviewKey: 'other:about-maker' });
    expect(h.db.report.rows).toHaveLength(1);
  });
});

describe('a creator reviews the client', () => {
  const input = { bookingId: 'b1', rating: 4, chips: ['On time'], text: 'Kind', tipCents: 500 };
  beforeEach(() => {
    h.db.review.findUnique = async ({ where }: any) => h.db.review.rows.find((r: any) => r.bookingId === where.bookingId_authorId.bookingId && r.authorId === where.bookingId_authorId.authorId) ?? null;
    h.db.review.rows.length = 0;
  });

  it('once, only after the release, and it shows on the client profile', async () => {
    h.db.booking.rows[0].status = 'DELIVERED';
    await expect(ReviewService.create('maker', input)).rejects.toMatchObject({ statusCode: 400 });
    h.db.booking.rows[0].status = 'RELEASED';
    expect(await ReviewService.create('maker', input)).toMatchObject({ subjectId: 'client', tipCents: 0 });
    await expect(ReviewService.create('maker', input)).rejects.toMatchObject({ statusCode: 409 });
    await expect(ReviewService.create('other', input)).rejects.toMatchObject({ statusCode: 403 });
    h.db.review.rows[0].author = { displayName: 'maker', handle: 'maker', avatarUrl: null };
    expect(await ProfileService.getMyStats('client')).toMatchObject({ rating: 4, ratingCount: 1, reviews: [{ rating: 4, chips: ['On time'], text: 'Kind', by: 'maker' }] });
    const [about] = (await ProfileService.getMyStats('client')).reviews;
    expect(about.reportedByMe).toBe(false);
    await h.db.report.create({ data: { reporterId: 'client', reviewId: about.id, reviewKey: `client:${about.id}` } });
    expect((await ProfileService.getMyStats('client')).reviews[0].reportedByMe).toBe(true);
    expect((await ProfileService.getMyStats('maker')).reviews).toEqual([]);
    expect(h.db.creatorProfile.rows[0].ratingCount).toBe(0);
  });
});
