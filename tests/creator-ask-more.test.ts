import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

// "Ask for more": back to the creator without a decline, then always through the review queue.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, notify: vi.fn(), ready: vi.fn() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: h.notify }));
vi.mock('../src/modules/Trusted/trusted.service', async (orig) => ({ ...(await orig<object>()), refreshTrusted: vi.fn(async () => false) }));
vi.mock('../src/modules/Discovery/discovery.emptyState', async (orig) => ({ ...(await orig<object>()), notifyCreatorJoined: vi.fn(async () => 0) }));
vi.mock('../src/modules/CreatorSetup/creatorSetup.readiness', async (orig) => ({ ...(await orig<object>()), assertCreatorReady: h.ready }));

import app from '../src/app';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { CreatorProfileService } from '../src/modules/CreatorProfile/creatorProfile.service';

const row = () => h.db.creatorProfile.rows[0];
const audits = (action: string) => h.db.auditLog.rows.filter((a: any) => a.action === action);
const decide = (body: object) =>
  request(app).post('/api/v1/admin/verifications/cp/decision').set('Authorization', `Bearer ${jwt.sign({ id: 'staff', mfa: 1000 }, 'test-secret')}`).send(body);
const ask = (reason = 'Add two more portraits.') => decide({ decision: 'ASK_MORE', reason });
const submit = () => CreatorProfileService.submit('maker');

beforeEach(async () => {
  vi.clearAllMocks();
  h.notify.mockResolvedValue(null);
  h.ready.mockResolvedValue({});
  const db: any = makeDb();
  h.db = db;
  for (const t of ['adminUser', 'creatorAccessRedemption', 'subscription', 'city', 'signupWaitlist']) db[t] = table(t);
  db.$queryRaw = vi.fn(async () => []);
  await db.user.create({ data: { id: 'staff', email: 'staff@x.test', role: 'ADMIN', deletedAt: null } });
  await db.user.create({ data: { id: 'maker', email: 'maker@x.test', role: 'BOTH', deletedAt: null, suspendedAt: null, signupAreaAt: new Date() } });
  await db.adminUser.create({ data: { id: 'a1', email: 'staff@x.test', role: 'ADMIN', removedAt: null, totpEnabledAt: new Date(1000) } });
  await db.creatorProfile.create({ data: { id: 'cp', userId: 'maker', displayName: 'Ana', status: 'PENDING', declineReason: null, declinedAt: null, featured: false, user: {} } });
  for (const [key, value] of [['CREATOR_REAPPLY_DAYS', 30], ['CREATOR_AUTO_APPROVE', true]]) await db.businessRule.create({ data: { key, value } });
  clearBusinessRuleCache();
});

describe('ASK_MORE', () => {
  it('sends the profile back with the reason, audited, and tells the creator on every channel', async () => {
    const r = await ask('  Add two more portraits.  ').expect(200);
    expect(r.body.data).toMatchObject({ id: 'cp', status: 'DRAFT', declineReason: 'Add two more portraits.', declinedAt: null });
    expect(audits('CREATOR_ASK_MORE')).toMatchObject([{ adminId: 'a1', target: 'creator:cp', meta: { reason: 'Add two more portraits.' } }]);
    expect(h.notify).toHaveBeenCalledTimes(1);
    const [userId, type, , opts] = h.notify.mock.calls[0];
    expect([userId, type]).toEqual(['maker', 'access.creator_ask_more']);
    expect(opts.body).toContain('Add two more portraits.');
    expect(opts.email).not.toBe(false);
    expect(opts.push).not.toBe(false);
  });

  it.each([[null], ['AGENCY'], ['PERSONAL']])('code %s, auto-approve on: no wait, and back to the queue with the reason kept', async (kind) => {
    if (kind) await h.db.creatorAccessRedemption.create({ data: { userId: 'maker', code: { kind } } });
    await ask().expect(200);
    expect((await submit()).status).toBe('PENDING');
    expect(row()).toMatchObject({ status: 'PENDING', declineReason: 'Add two more portraits.', declinedAt: null });
    expect(audits('CREATOR_AUTO_APPROVED')).toHaveLength(0);
    // A second round works too, and an approval clears the reason.
    await ask('One more.').expect(200);
    expect((await submit()).status).toBe('PENDING');
    await decide({ decision: 'APPROVE' }).expect(200);
    expect(row()).toMatchObject({ status: 'APPROVED', declineReason: null });
  });

  it('needs a reason of at most 500 characters', async () => {
    await decide({ decision: 'ASK_MORE' }).expect(400);
    await ask('   ').expect(400);
    await ask('x'.repeat(501)).expect(400);
    expect(row().status).toBe('PENDING');
    expect(h.notify).not.toHaveBeenCalled();
  });

  it.each(['DRAFT', 'APPROVED', 'REJECTED', 'SUSPENDED', 'LEFT'])('409 for %s, nothing changes', async (status) => {
    row().status = status;
    await ask().expect(409);
    expect(row()).toMatchObject({ status, declineReason: null });
    expect(h.db.auditLog.rows).toHaveLength(0);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it.each(['DRAFT', 'APPROVED', 'REJECTED', 'SUSPENDED', 'LEFT'])('409 for %s with APPROVE and REJECT too', async (status) => {
    row().status = status;
    await decide({ decision: 'APPROVE' }).expect(409);
    await decide({ decision: 'REJECT', reason: 'No' }).expect(409);
    expect(row()).toMatchObject({ status, declineReason: null, declinedAt: null });
    expect(h.db.auditLog.rows).toHaveLength(0);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('approve and reject at once: one decision', async () => {
    const out = await Promise.all([decide({ decision: 'APPROVE' }), decide({ decision: 'REJECT', reason: 'No' })]);
    expect(out.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('two admins at once: one wins; an unknown creator is 404', async () => {
    const out = await Promise.all([ask('A reason'), ask('B reason')]);
    expect(out.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(h.notify).toHaveBeenCalledTimes(1);
    row().id = 'other';
    await ask().expect(404);
  });

  it('is not for SUPPORT', async () => {
    h.db.adminUser.rows[0].role = 'SUPPORT';
    await ask().expect(403);
  });
});

it('REJECT still starts the wait', async () => {
  await decide({ decision: 'REJECT', reason: 'No' }).expect(200);
  expect(row()).toMatchObject({ status: 'REJECTED', declineReason: 'No' });
  expect(row().declinedAt).toBeInstanceOf(Date);
  await expect(submit()).rejects.toMatchObject({ code: 'REAPPLY_TOO_SOON' });
});

it.each([[true, new Date(0)], [false, null]])('approved while the city is open = %s: the opening is settled only then', async (marketOpen, openToldAt) => {
  Object.assign(row(), { marketOpen, openToldAt: null });
  await decide({ decision: 'APPROVE' }).expect(200);
  expect(row()).toMatchObject({ status: 'APPROVED', openToldAt });
});

it.each([[true, new Date(0)], [false, null]])('the same without a review, city open = %s', async (marketOpen, openToldAt) => {
  Object.assign(row(), { status: 'DRAFT', marketOpen, openToldAt: null });
  expect((await submit()).status).toBe('APPROVED');
  expect(row().openToldAt).toEqual(openToldAt);
});
