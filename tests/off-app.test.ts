import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/modules/AiTools/aiTools.service', async (orig) => ({ ...(await orig<object>()), classifyReportLater: vi.fn() }));

import app from '../src/app';
import { listOffAppSigns, offAppLevel } from '../src/modules/Admin/admin.offApp';
import { ReportService } from '../src/modules/Report/report.service';
import { createReportSchema } from '../src/modules/Report/report.validation';

const now = new Date('2026-12-20T12:00:00Z');
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
const PAGE = { skip: 0, limit: 20 };
const signs = () => listOffAppSigns(PAGE, now).then((r) => r.rows);

beforeEach(async () => {
  h.db = makeDb();
  h.db.report = table('report', () => ({ status: 'OPEN', reviewId: null, bookingId: null, details: null }));
  h.db.violation = table('violation');
  for (const id of ['client', 'maker', 'other']) await h.db.user.create({ data: { id, email: `${id}@x.io`, displayName: id, handle: id, deletedAt: null, suspendedAt: null } });
  await h.db.creatorProfile.create({ data: { id: 'cp', userId: 'maker' } });
  await h.db.booking.create({ data: { id: 'b1', clientId: 'client', creatorId: 'cp', status: 'STARTED', format: 'VIDEO' } });
  // The fake database has no relation filters, so the shared-booking test is answered here.
  h.db.booking.count = async ({ where }: any) =>
    h.db.booking.rows.filter((b: any) => (!where.id || b.id === where.id) && where.OR.some((o: any) => o.clientId === b.clientId && o.creator.userId === 'maker')).length;
});

describe('reporting the other side of a booking', () => {
  const body = { bookingId: 'b1', reason: 'ASKED_OFF_APP' };

  it.each([['client', 'maker'], ['maker', 'client']])('%s reports %s with only the booking', async (me, them) => {
    expect(await ReportService.create(me, body)).toMatchObject({ reporterId: me, targetUserId: them, bookingId: 'b1', reason: 'ASKED_OFF_APP' });
  });

  it('answering twice keeps one open report, and a closed one can be reported again', async () => {
    const first = await ReportService.create('client', body);
    expect((await ReportService.create('client', body)).id).toBe(first.id);
    expect(h.db.report.rows).toHaveLength(1);
    h.db.report.rows[0].status = 'DISMISSED';
    await ReportService.create('client', body);
    expect(h.db.report.rows).toHaveLength(2);
  });

  it('404 for someone who is not in the booking, and for a booking that does not exist', async () => {
    await expect(ReportService.create('other', body)).rejects.toMatchObject({ statusCode: 404 });
    await expect(ReportService.create('client', { ...body, bookingId: 'nope' })).rejects.toMatchObject({ statusCode: 404 });
    expect(h.db.report.rows).toHaveLength(0);
  });

  it('403 when the named person is not the other side', async () => {
    await expect(ReportService.create('client', { ...body, targetUserId: 'other' })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('the request needs a person, a booking or a review', () => {
    const id = '5f0c1a52-6a0f-4f6b-9a53-0c8f1b1f2a11';
    expect(createReportSchema.safeParse({ body: { reason: 'ASKED_OFF_APP', bookingId: id } }).success).toBe(true);
    expect(createReportSchema.safeParse({ body: { reason: 'ASKED_OFF_APP' } }).success).toBe(false);
  });
});

describe('off-app signs', () => {
  const report = (reporterId: string, targetUserId: string, over: object = {}) =>
    h.db.report.create({ data: { reporterId, targetUserId, reason: 'ASKED_OFF_APP', bookingId: 'b1', createdAt: ago(1), ...over } });
  const cancelled = async (id: string, joined: string[], over: object = {}) => {
    await h.db.booking.create({ data: { id, clientId: 'client', creatorId: 'cp', format: 'VIDEO', status: 'CANCELLED_BY_CLIENT', cancelledBy: 'client', cancelTier: 'LATE', cancelledAt: ago(2), ...over } });
    for (const actorId of joined) await h.db.bookingEvent.create({ data: { bookingId: id, actorId, from: 'ACCEPTED', to: 'ACCEPTED', meta: { callJoin: 'x' } } });
  };

  it.each([
    [{ reporters: 0, cancelledAfterCall: 1, blockedMessages: 2 }, null],
    [{ reporters: 1, cancelledAfterCall: 0, blockedMessages: 0 }, 'LOOK'],
    [{ reporters: 2, cancelledAfterCall: 0, blockedMessages: 0 }, 'HIGH'],
    [{ reporters: 0, cancelledAfterCall: 2, blockedMessages: 0 }, 'LOOK'],
    [{ reporters: 0, cancelledAfterCall: 2, blockedMessages: 3 }, 'HIGH'],
  ])('level of %o is %s', (c, want) => expect(offAppLevel(c)).toBe(want));

  it('counts people, not reports, and leaves out dismissed, old and other reports', async () => {
    await report('client', 'maker');
    await report('client', 'maker');
    await report('other', 'client', { status: 'DISMISSED' });
    await report('maker', 'client', { createdAt: ago(91) });
    await report('maker', 'client', { reason: 'HARASSMENT' });
    expect(await signs()).toEqual([
      { userId: 'maker', user: { id: 'maker', displayName: 'maker', handle: 'maker' }, suspended: false, level: 'LOOK', reporters: 1, cancelledAfterCall: 0, blockedMessages: 0, lastAt: ago(1), bookingId: 'b1' },
    ]);
  });

  it('counts a cancel only for the one who cancelled, after both were in the call', async () => {
    await cancelled('c1', ['client', 'maker']);
    expect(await signs()).toEqual([]);
    await cancelled('c2', ['client', 'maker']);
    await cancelled('c3', ['maker']);
    await cancelled('c4', ['client', 'maker'], { cancelTier: 'NO_SHOW', cancelledBy: 'maker' });
    await cancelled('c5', ['client', 'maker'], { format: 'IN_PERSON' });
    expect(await signs()).toMatchObject([{ userId: 'client', level: 'LOOK', cancelledAfterCall: 2 }]);
  });

  it('puts the strongest first, pages, and hides deleted accounts', async () => {
    await report('client', 'other');
    for (let i = 0; i < 3; i++) await h.db.violation.create({ data: { userId: 'maker', createdAt: ago(5) } });
    await report('client', 'maker', { createdAt: ago(6) });
    expect((await signs()).map((r) => [r.userId, r.level])).toEqual([['maker', 'HIGH'], ['other', 'LOOK']]);
    expect(await listOffAppSigns({ skip: 1, limit: 1 }, now)).toMatchObject({ total: 2, rows: [{ userId: 'other' }] });
    h.db.user.rows.find((u: any) => u.id === 'maker').deletedAt = now;
    expect((await signs()).map((r) => r.userId)).toEqual(['other']);
  });

  it('is closed to people who are not staff', async () => {
    const url = '/api/v1/admin/off-app-signs';
    expect((await request(app).get(url)).status).toBe(401);
    h.db.user.rows[0].role = 'CLIENT';
    const r = await request(app).get(url).set({ Authorization: `Bearer ${jwt.sign({ id: 'client', role: 'CLIENT' }, 'test-secret')}` });
    expect([401, 403]).toContain(r.status);
  });
});
