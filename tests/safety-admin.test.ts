import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

const db = vi.hoisted(() => {
  const m: Record<string, Record<string, ReturnType<typeof vi.fn>>> = {};
  const model = (...fns: string[]) => Object.fromEntries(fns.map((f) => [f, vi.fn()]));
  m.user = model('findUnique', 'update', 'findMany', 'count');
  m.adminUser = model('findUnique');
  m.auditLog = model('create', 'findMany', 'count');
  m.strike = model('count', 'create');
  m.creatorProfile = model('findUnique', 'update', 'updateMany', 'count');
  m.conversation = model('count');
  m.meetup = model('count');
  m.workshop = model('count');
  m.booking = model('count', 'findUnique');
  m.promoCode = model('create');
  m.businessRule = model('upsert');
  m.report = model('findUnique', 'update', 'findFirst', 'create');
  const root: Record<string, unknown> = { ...m, $transaction: vi.fn() };
  (root.$transaction as ReturnType<typeof vi.fn>).mockImplementation((fn: (tx: unknown) => unknown) => fn(root));
  return root as Record<string, Record<string, ReturnType<typeof vi.fn>>> & { $transaction: ReturnType<typeof vi.fn> };
});

vi.mock('../src/lib/prisma', () => ({ prisma: db }));

const rules: Record<string, unknown> = {
  TRUSTED_MIN_BOOKINGS: 20,
  TRUSTED_MIN_CLIENTS: 10,
  TRUSTED_MIN_RATING: 4.5,
  TRUSTED_MAX_CANCEL_RATE: 0.05,
  TRUSTED_REQUIRES_VERIFIED: true,
  STRIKE_LADDER: ['WARNING', 'TRUSTED_LOSS', 'REMOVAL'],
};
vi.mock('../src/lib/businessRules', () => ({
  getBusinessRule: vi.fn(async (k: string) => rules[k]),
  clearBusinessRuleCache: vi.fn(),
}));

import app from '../src/app';
import { setDisputeExecutor } from '../src/modules/Admin/admin.service';
import { canReport } from '../src/modules/Report/report.service';
import { issueStrike, nextStrikeLevel } from '../src/modules/Strike/strike.service';
import { meetsTrusted, TrustedRules, TrustedStats } from '../src/modules/Trusted/trusted.service';

// auth() loads the role from the DB, so the token's user id carries the role for the mock below.
const token = (role: string) => jwt.sign({ email: `${role}@x.test`, role, id: `u-${role}`, mfa: 1000 }, 'test-secret');

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
    id: where.id, email: 'x@x.test', role: where.id.startsWith('u-') ? where.id.slice(2) : 'CLIENT', deletedAt: null,
  }));
});

describe('admin access and audit', () => {
  it('rejects missing token and non-admin roles', async () => {
    expect((await request(app).get('/api/v1/admin/overview')).status).toBe(401);
    const res = await request(app).get('/api/v1/admin/overview').set('Authorization', token('CLIENT'));
    expect(res.status).toBe(403);
    const res2 = await request(app).get('/api/v1/admin/users').set('Authorization', token('CREATOR'));
    expect(res2.status).toBe(403);
  });

  it('gives an ADMIN user with no AdminUser row no session', async () => {
    db.adminUser.findUnique.mockResolvedValue(null);
    const res = await request(app).get('/api/v1/admin/audit-log').set('Authorization', token('ADMIN'));
    expect(res.status).toBe(401);
  });

  it('writes an audit row for a write (business rule edit) and clears the cache', async () => {
    db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'ADMIN', totpEnabledAt: new Date(1000) });
    db.businessRule.upsert.mockResolvedValue({ key: 'PLUS_TRIAL_DAYS', value: 7 });
    const res = await request(app)
      .put('/api/v1/admin/business-rules/PLUS_TRIAL_DAYS')
      .set('Authorization', token('ADMIN'))
      .send({ value: 7 });
    expect(res.status).toBe(200);
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
    expect(db.auditLog.create.mock.calls[0][0].data).toMatchObject({ adminId: 'a1', action: 'RULE_UPDATE', target: 'rule:PLUS_TRIAL_DAYS' });
    const { clearBusinessRuleCache } = await import('../src/lib/businessRules');
    expect(clearBusinessRuleCache).toHaveBeenCalled();
  });

  it('writes an audit row when issuing a strike', async () => {
    db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'ADMIN', totpEnabledAt: new Date(1000) });
    db.strike.count.mockResolvedValue(0);
    db.strike.create.mockResolvedValue({ id: 's1', level: 'WARNING' });
    const id = '11111111-1111-4111-8111-111111111111';
    const res = await request(app).post(`/api/v1/admin/users/${id}/strikes`).set('Authorization', token('ADMIN')).send({ reason: 'off-app' });
    expect(res.status).toBe(201);
    expect(db.auditLog.create.mock.calls[0][0].data.action).toBe('STRIKE_ISSUED');
  });

  it('dispute resolve runs the registered money move, then writes the audit row', async () => {
    db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'ADMIN', totpEnabledAt: new Date(1000) });
    db.booking.findUnique.mockResolvedValue({ id: 'b1', status: 'DISPUTED', priceCents: 5000 });
    const exec = vi.fn().mockResolvedValue(undefined);
    setDisputeExecutor(exec);
    const res = await request(app).post('/api/v1/admin/disputes/b1/resolve').set('Authorization', token('ADMIN')).send({ resolution: 'SPLIT', clientCents: 2000 });
    expect(res.status).toBe(200);
    expect(exec).toHaveBeenCalledWith('b1', expect.objectContaining({ resolution: 'SPLIT', clientCents: 2000 }), 'a1');
    expect(db.auditLog.create.mock.calls[0][0].data).toMatchObject({ adminId: 'a1', action: 'DISPUTE_SPLIT', target: 'booking:b1' });
  });

  it('dispute resolve writes no audit row when the money move fails', async () => {
    db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'ADMIN', totpEnabledAt: new Date(1000) });
    db.booking.findUnique.mockResolvedValue({ id: 'b1', status: 'DISPUTED', priceCents: 5000 });
    setDisputeExecutor(vi.fn().mockRejectedValue(new Error('stripe down')));
    const res = await request(app).post('/api/v1/admin/disputes/b1/resolve').set('Authorization', token('ADMIN')).send({ resolution: 'REFUND' });
    expect(res.status).toBe(500);
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('Trusted rule edges', () => {
  const rule: TrustedRules = { minBookings: 20, minClients: 10, minRating: 4.5, maxCancelRate: 0.05, requiresVerified: true };
  const ok: TrustedStats = { completedCount: 20, uniqueClients: 10, ratingSum: 90, ratingCount: 20, cancelCount: 1, idVerified: true, hasTrustedLossStrike: false };

  it('passes exactly at every threshold', () => {
    expect(meetsTrusted(ok, rule)).toBe(true);
  });
  it('fails one below each threshold', () => {
    expect(meetsTrusted({ ...ok, completedCount: 19 }, rule)).toBe(false);
    expect(meetsTrusted({ ...ok, uniqueClients: 9 }, rule)).toBe(false);
    expect(meetsTrusted({ ...ok, ratingSum: 89 }, rule)).toBe(false); // 4.45
    expect(meetsTrusted({ ...ok, cancelCount: 2 }, rule)).toBe(false); // 2/22 > 5%
    expect(meetsTrusted({ ...ok, idVerified: false }, rule)).toBe(false);
    expect(meetsTrusted({ ...ok, ratingSum: 0, ratingCount: 0 }, rule)).toBe(false);
  });
  it('a Trusted-loss strike blocks the badge; verification can be switched off', () => {
    expect(meetsTrusted({ ...ok, hasTrustedLossStrike: true }, rule)).toBe(false);
    expect(meetsTrusted({ ...ok, idVerified: false }, { ...rule, requiresVerified: false })).toBe(true);
  });
  it('uses rule values, not constants', () => {
    expect(meetsTrusted({ ...ok, completedCount: 5, uniqueClients: 3, cancelCount: 0 }, { ...rule, minBookings: 5, minClients: 3 })).toBe(true);
  });
});

describe('report eligibility', () => {
  it('allows people you booked (either direction)', async () => {
    db.booking.count.mockResolvedValue(1);
    expect(await canReport('a', 'b')).toBe(true);
    const where = db.booking.count.mock.calls[0][0].where;
    expect(where.OR).toHaveLength(2);
  });
  it.each(['creatorProfile', 'conversation', 'meetup', 'workshop'])('allows someone found by %s without a booking', async (found) => {
    db.booking.count.mockResolvedValue(0);
    for (const m of ['creatorProfile', 'conversation', 'meetup', 'workshop']) db[m].count.mockResolvedValue(m === found ? 1 : 0);
    expect(await canReport('a', 'b')).toBe(true);
    // A booking that is not shared is never a way in.
    expect(await canReport('a', 'b', 'someone-elses-booking')).toBe(false);
    db.user.findUnique.mockResolvedValueOnce({ role: 'CREATOR', deletedAt: new Date() });
    expect(await canReport('a', 'b')).toBe(false);
    db.user.findUnique.mockResolvedValueOnce({ role: 'ADMIN', deletedAt: null });
    expect(await canReport('a', 'b')).toBe(false);
    db.user.findUnique.mockResolvedValueOnce(null);
    expect(await canReport('a', 'b')).toBe(false);
    for (const m of ['creatorProfile', 'conversation', 'meetup', 'workshop']) db[m].count.mockResolvedValue(0);
  });
  it('takes contact details, returns nothing internal, keeps a repeat as one report, and has a limit', async () => {
    db.booking.count.mockResolvedValue(0);
    db.creatorProfile.count.mockResolvedValue(1);
    db.report.findFirst.mockResolvedValue(null);
    db.report.create.mockImplementation(async ({ data }: { data: object }) => ({ id: 'r1', status: 'OPEN', aiUrgency: 'HIGH', aiUrgencyReason: 'x', ...data }));
    const send = () => request(app).post('/api/v1/reports').set('Authorization', token('CREATOR'))
      .send({ targetUserId: '22222222-2222-4222-8222-222222222222', reason: 'ASKED_OFF_APP', details: 'Wrote: text me on 202-555-0143' });
    const first = await send();
    expect(first.status).toBe(201);
    expect(Object.keys(first.body.data).sort()).toEqual(['id', 'reason', 'status']);
    db.report.findFirst.mockResolvedValue({ id: 'r1', status: 'OPEN', reason: 'ASKED_OFF_APP', createdAt: new Date() });
    expect((await send()).body.data.id).toBe('r1');
    expect(db.report.create).toHaveBeenCalledTimes(1);
    let last = 0;
    for (let i = 0; i < 20; i++) last = (await send()).status;
    expect(last).toBe(429);
    db.creatorProfile.count.mockResolvedValue(0);
  });
  it('refuses strangers and self', async () => {
    db.booking.count.mockResolvedValue(0);
    expect(await canReport('a', 'b')).toBe(false);
    expect(await canReport('a', 'a')).toBe(false);
  });
  it('POST /reports returns 403 for a stranger', async () => {
    db.booking.count.mockResolvedValue(0);
    const res = await request(app)
      .post('/api/v1/reports')
      .set('Authorization', token('CLIENT'))
      .send({ targetUserId: '22222222-2222-4222-8222-222222222222', reason: 'ASKED_OFF_APP' });
    expect(res.status).toBe(403);
  });
});

describe('strike ladder', () => {
  const ladder = ['WARNING', 'TRUSTED_LOSS', 'REMOVAL'] as const;
  it('walks warn, trusted loss, removal and stays on the last step', () => {
    expect([0, 1, 2, 3, 9].map((n) => nextStrikeLevel(n, [...ladder]))).toEqual(['WARNING', 'TRUSTED_LOSS', 'REMOVAL', 'REMOVAL', 'REMOVAL']);
  });
  it('first strike only warns', async () => {
    db.strike.count.mockResolvedValue(0);
    db.strike.create.mockResolvedValue({ level: 'WARNING' });
    await issueStrike('u1', 'x');
    expect(db.strike.create.mock.calls[0][0].data.level).toBe('WARNING');
    expect(db.creatorProfile.updateMany).not.toHaveBeenCalled();
  });
  it('second strike drops Trusted; third removes the account', async () => {
    db.strike.count.mockResolvedValue(1);
    db.strike.create.mockResolvedValue({ level: 'TRUSTED_LOSS' });
    await issueStrike('u1', 'x');
    expect(db.creatorProfile.updateMany.mock.calls[0][0].data).toEqual({ trusted: false });

    db.strike.count.mockResolvedValue(2);
    db.strike.create.mockResolvedValue({ level: 'REMOVAL' });
    await issueStrike('u1', 'x');
    expect(db.creatorProfile.updateMany.mock.calls[1][0].data).toMatchObject({ status: 'SUSPENDED' });
    expect(db.user.update.mock.calls.some((c) => c[0].data.deletedAt)).toBe(true);
  });
});
