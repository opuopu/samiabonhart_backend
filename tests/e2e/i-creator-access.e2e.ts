import { describe, expect, it } from 'vitest';
import { admin, api, bearer, outbox, prisma, setLocation, signUp, TUser, V1 } from './helpers';

/** Wait for fire-and-forget notifications. */
async function until(check: () => Promise<boolean> | boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out');
}

const status = async (u: TUser) => (await api().get(`${V1}/creator-access/status`).set(bearer(u))).body.data;

const NO_ACCESS = { required: true, granted: false, kind: null, agencyName: null, plusUntil: null, plus: null, request: null, review: null };

describe('journey i: creator access (ADR-0012, ADR-0013)', () => {
  it('blocked without a code, redeems one, then creator setup works', async () => {
    const a = await admin();
    let r = await api().post(`${V1}/admin/creator-codes`).set(bearer(a)).send({ code: 'mk-launch', maxUses: 1, note: 'Launch batch' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.code).toBe('MK-LAUNCH');
    const codeId = r.body.data.id as string;

    const u = await signUp('gated');
    await setLocation(u, 38.95, -77.0);
    expect(await status(u)).toEqual(NO_ACCESS);

    // Blocked everywhere a creator would start.
    r = await api().patch(`${V1}/auth/me/role`).set(bearer(u)).send({ role: 'CREATOR' });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('CREATOR_ACCESS_REQUIRED');
    r = await api().post(`${V1}/creator/me`).set(bearer(u)).send({ displayName: 'Gated Maker', city: 'Washington', skills: ['Photo'] });
    expect(r.body.code).toBe('CREATOR_ACCESS_REQUIRED');
    // Client features still work.
    expect((await api().get(`${V1}/me`).set(bearer(u))).body.data.creatorAccess).toEqual({ required: true, granted: false });

    r = await api().post(`${V1}/creator-access/redeem`).set(bearer(u)).send({ code: 'NOT-A-CODE' });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('INVALID_CODE');

    r = await api().post(`${V1}/creator-access/redeem`).set(bearer(u)).send({ code: ' mk-launch ' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // Codes made by admin are agency codes: free Plus for a year (ADR-0013).
    expect(r.body.data).toEqual({ granted: true, kind: 'AGENCY', agencyName: null, plusUntil: expect.any(String) });
    const days = (new Date(r.body.data.plusUntil).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(364);
    expect(days).toBeLessThanOrEqual(365);
    // Same user, same code: idempotent, still one use.
    r = await api().post(`${V1}/creator-access/redeem`).set(bearer(u)).send({ code: 'MK-LAUNCH' });
    expect(r.status).toBe(200);
    expect((await prisma.creatorAccessCode.findUniqueOrThrow({ where: { id: codeId } })).usedCount).toBe(1);
    expect(await prisma.subscription.count({ where: { userId: u.id, store: 'COMP' } })).toBe(1);
    expect(await status(u)).toMatchObject({ granted: true, kind: 'AGENCY', plus: { active: true }, request: null });

    // The code had one use: the next person is turned away.
    const late = await signUp('late');
    r = await api().post(`${V1}/creator-access/redeem`).set(bearer(late)).send({ code: 'MK-LAUNCH' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('CODE_USED_UP');

    // Setup now goes through.
    r = await api().patch(`${V1}/auth/me/role`).set(bearer(u)).send({ role: 'CREATOR' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    r = await api().post(`${V1}/creator/me`).set(bearer(u)).send({ displayName: 'Gated Maker', city: 'Washington', skills: ['Photo'] });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    r = await api().post(`${V1}/offers`).set(bearer(u)).send({ title: 'Photos', mode: 'FORME', goals: ['PHOTO'], durationMin: 60, priceCents: 5000 });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect((await api().get(`${V1}/auth/me`).set(bearer(u))).body.data.creatorAccess).toEqual({ required: true, granted: true });

    r = await api().get(`${V1}/admin/creator-codes/${codeId}/redemptions`).set(bearer(a));
    expect(r.status).toBe(200);
    expect(r.body.data.map((x: { userId: string }) => x.userId)).toEqual([u.id]);
    expect(await prisma.auditLog.count({ where: { action: 'CREATOR_CODE_CREATE' } })).toBe(1);
  });

  it('a user without a code requests access; admin approves and mails a one-time code; setup works', async () => {
    const a = await admin();
    const u = await signUp('asker');

    let r = await api().post(`${V1}/creator-access/requests`).set(bearer(u)).send({ name: 'Ana Lee', city: 'Washington', socialUrl: 'https://instagram.com/ana', note: 'Food and travel reels.' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toEqual({ status: 'PENDING' });
    // A second request while one is PENDING gets the same answer and creates nothing (ADR-0013).
    r = await api().post(`${V1}/creator-access/requests`).set(bearer(u)).send({ name: 'Ana Lee', city: 'Washington' });
    expect(r.status).toBe(201);
    expect(r.body.data).toEqual({ status: 'PENDING' });
    const mine = await prisma.creatorAccessRequest.findMany({ where: { OR: [{ userId: u.id }, { email: u.email }] } });
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ status: 'PENDING', userId: u.id, email: u.email, note: 'Food and travel reels.' });
    const requestId = mine[0].id;
    expect(await status(u)).toMatchObject({ granted: false, request: { status: 'PENDING', reason: null } });

    r = await api().get(`${V1}/admin/creator-access-requests?status=PENDING`).set(bearer(a));
    expect(r.body.data.map((x: { id: string }) => x.id)).toEqual([requestId]);

    r = await api().post(`${V1}/admin/creator-access-requests/${requestId}/approve`).set(bearer(a));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.status).toBe('APPROVED');
    const code = r.body.data.code as string;
    expect(code).toMatch(/^MKR-[A-Z0-9]{6}$/);
    r = await api().post(`${V1}/admin/creator-access-requests/${requestId}/approve`).set(bearer(a));
    expect(r.body.code).toBe('REQUEST_NOT_PENDING');
    expect(await prisma.creatorAccessCode.count({ where: { kind: 'PERSONAL' } })).toBe(1);

    // Approval mails a personal code; access comes only when it is redeemed.
    expect(await status(u)).toMatchObject({ required: true, granted: false, request: { status: 'APPROVED', reason: null } });
    expect((await api().patch(`${V1}/auth/me/role`).set(bearer(u)).send({ role: 'BOTH' })).status).toBe(403);
    await until(() => outbox.some((m) => m.to === u.email && m.text.includes(code)));

    r = await api().post(`${V1}/creator-access/redeem`).set(bearer(u)).send({ code });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ granted: true, kind: 'PERSONAL', agencyName: null, plusUntil: null });
    expect(await status(u)).toMatchObject({ granted: true, kind: 'PERSONAL', plus: null, request: { status: 'APPROVED', reason: null } });
    // Personal codes work once.
    const late = await signUp('late2');
    r = await api().post(`${V1}/creator-access/redeem`).set(bearer(late)).send({ code });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('CODE_USED_UP');

    r = await api().patch(`${V1}/auth/me/role`).set(bearer(u)).send({ role: 'BOTH' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);

    // A declined request keeps the user blocked and shows the reason.
    const v = await signUp('declined');
    r = await api().post(`${V1}/creator-access/requests`).set(bearer(v)).send({ name: 'Bo', city: 'Austin' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const theirs = await prisma.creatorAccessRequest.findFirstOrThrow({ where: { userId: v.id } });
    r = await api().post(`${V1}/admin/creator-access-requests/${theirs.id}/decline`).set(bearer(a)).send({ reason: 'Add a portfolio link' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await status(v)).toEqual({ ...NO_ACCESS, request: { status: 'DECLINED', reason: 'Add a portfolio link' } });
    expect((await api().patch(`${V1}/auth/me/role`).set(bearer(v)).send({ role: 'CREATOR' })).status).toBe(403);
    await until(() => outbox.some((m) => m.to === v.email && /invitation request/i.test(m.subject)));
    // After a decline the user may ask again.
    r = await api().post(`${V1}/creator-access/requests`).set(bearer(v)).send({ name: 'Bo', city: 'Austin' });
    expect(r.status).toBe(201);
    expect(await prisma.creatorAccessRequest.count({ where: { userId: v.id } })).toBe(2);
  });
});
