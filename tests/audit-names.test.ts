import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

const db = vi.hoisted(() => {
  const m: Record<string, Record<string, ReturnType<typeof vi.fn>>> = {};
  for (const name of ['user', 'adminUser', 'auditLog', 'creatorProfile', 'meetup', 'workshop', 'offer', 'studioContract', 'booking', 'studioBookingRequest']) {
    m[name] = { findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn() };
  }
  return m;
});
vi.mock('../src/lib/prisma', () => ({ prisma: db }));

import app from '../src/app';

const token = (role: string) => jwt.sign({ email: `${role}@x.test`, role, id: `u-${role}`, mfa: 1000 }, 'test-secret');
const log = (role = 'ADMIN') => request(app).get('/api/v1/admin/audit-log').set('Authorization', token(role));
const admin = { email: 'boss@x.test' };
const row = (action: string, target: string, by: typeof admin | null = admin, meta: unknown = null) =>
  ({ id: `${action}-${target}`, adminId: by ? 'a1' : null, admin: by, action, target, meta, at: new Date(0) });
const person = (id: string, displayName: string | null, deletedAt: Date | null = null, email = `${id}@x.test`) =>
  ({ id, email, displayName, handle: `${id}_h`, deletedAt });

beforeEach(() => {
  vi.resetAllMocks();
  db.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({ id: where.id, role: where.id.slice(2), deletedAt: null }));
  db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'ADMIN', totpEnabledAt: new Date(1000) });
  for (const model of Object.values(db)) model.findMany.mockResolvedValue([]);
  db.auditLog.count.mockResolvedValue(1);
});

describe('names in the audit log', () => {
  it('names actors and targets with one query per kind', async () => {
    db.auditLog.findMany.mockResolvedValue([
      row('USER_SUSPEND', 'user:p1'),
      row('USER_RESTORE', 'user:p2'),
      row('MEETUP_APPROVE', 'meetup:m1'),
      row('MEETUP_CHANGED_BY_HOST', 'meetup:m2', null, { userId: 'p1' }),
      row('WORKSHOP_CANCEL', 'workshop:w1'),
      row('OFFER_HIDE', 'offer:o1'),
      row('CHECKIN_UNLOCK', 'booking:b1'),
      row('CONTRACT', 'contract:c1'),
      row('CREATOR_FEATURE', 'creator:cr1'),
      row('STUDIO_BOOKING_CANCELLED', 'studio-request:s1', null),
      row('CREATOR_AUTO_APPROVED', 'creator:cr1', null, { userId: 'p1' }),
      row('ADMIN_REMOVE', 'admin:gone@x.test'),
    ]);
    db.user.findMany.mockResolvedValue([person('p1', 'Ana Ruiz'), person('p2', null), person('boss', 'Lee Owner', null, admin.email)]);
    db.meetup.findMany.mockResolvedValue([{ id: 'm1', title: 'Harbour walk' }, { id: 'm2', title: 'Night lights' }]);
    db.workshop.findMany.mockResolvedValue([{ id: 'w1', title: 'Light basics' }]);
    db.offer.findMany.mockResolvedValue([{ id: 'o1', title: 'Portrait walk' }]);
    db.booking.findMany.mockResolvedValue([{ id: 'b1', offerTitle: 'Dawn session' }]);
    db.studioContract.findMany.mockResolvedValue([{ id: 'c1', title: 'Wedding terms' }]);
    const maya = { displayName: 'Maya Torres', user: { handle: 'maya', deletedAt: null } };
    db.creatorProfile.findMany.mockResolvedValue([{ id: 'cr1', ...maya }]);
    db.studioBookingRequest.findMany.mockResolvedValue([{ id: 's1', creator: maya }]);

    const res = await log();
    expect(res.status).toBe(200);
    expect(res.body.data.map((r: { actorName: string; targetName: string }) => [r.actorName, r.targetName])).toEqual([
      ['Lee Owner', 'Ana Ruiz'],
      ['Lee Owner', '@p2_h'],
      ['Lee Owner', 'Harbour walk'],
      ['Ana Ruiz', 'Night lights'],
      ['Lee Owner', 'Light basics'],
      ['Lee Owner', 'Portrait walk'],
      ['Lee Owner', 'Dawn session'],
      ['Lee Owner', 'Wedding terms'],
      ['Lee Owner', 'Maya Torres'],
      ['Maya Torres', null],
      [null, 'Maya Torres'],
      ['Lee Owner', null],
    ]);
    for (const [name, model] of Object.entries(db)) {
      if (name !== 'adminUser') expect(model.findMany.mock.calls.length, name).toBeLessThanOrEqual(1);
    }
    expect(JSON.stringify(res.body.data.map((r: { actorName: string; targetName: string }) => [r.actorName, r.targetName]))).not.toContain('x.test');
  });

  it('gives no name for a deleted account', async () => {
    db.auditLog.findMany.mockResolvedValue([
      row('CREATOR_ACCOUNT_DELETED', 'creator:cr1', null, { userId: 'p1' }),
      row('USER_SUSPEND', 'user:p1'),
    ]);
    db.user.findMany.mockResolvedValue([person('p1', 'Ana Ruiz', new Date()), person('boss', 'Lee Owner', new Date(), admin.email)]);
    db.creatorProfile.findMany.mockResolvedValue([{ id: 'cr1', displayName: 'Ana Ruiz', user: { handle: 'ana', deletedAt: new Date() } }]);
    const res = await log();
    expect(res.body.data).toMatchObject([{ actorName: null, targetName: null }, { actorName: null, targetName: null }]);
    expect(res.body.data[0]).not.toHaveProperty('admin');
  });

  it('asks for nothing on an empty page', async () => {
    db.auditLog.findMany.mockResolvedValue([]);
    expect((await log()).status).toBe(200);
    expect(db.user.findMany).not.toHaveBeenCalled();
    expect(db.meetup.findMany).not.toHaveBeenCalled();
  });

  it('keeps the rights: developers read, support and clients do not', async () => {
    db.auditLog.findMany.mockResolvedValue([]);
    db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'DEVELOPER', totpEnabledAt: new Date(1000) });
    expect((await log()).status).toBe(200);
    db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'SUPPORT', totpEnabledAt: new Date(1000) });
    expect((await log()).status).toBe(403);
    expect((await log('CLIENT')).status).toBe(403);
    expect(db.auditLog.findMany).toHaveBeenCalledTimes(1);
  });
});
