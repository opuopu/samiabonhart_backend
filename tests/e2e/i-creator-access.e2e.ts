import { describe, expect, it } from 'vitest';
import { pushes } from './fakes';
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

describe('journey i: creator access (ADR-0012)', () => {
  it('blocked without a code, redeems one, then creator setup works', async () => {
    const a = await admin();
    let r = await api().post(`${V1}/admin/creator-codes`).set(bearer(a)).send({ code: 'mk-launch', maxUses: 1, note: 'Launch batch' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.code).toBe('MK-LAUNCH');
    const codeId = r.body.data.id as string;

    const u = await signUp('gated');
    await setLocation(u, 38.95, -77.0);
    expect(await status(u)).toEqual({ required: true, granted: false, request: null });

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
    expect(r.body.data).toEqual({ granted: true });
    // Same user, same code: idempotent, still one use.
    r = await api().post(`${V1}/creator-access/redeem`).set(bearer(u)).send({ code: 'MK-LAUNCH' });
    expect(r.status).toBe(200);
    expect((await prisma.creatorAccessCode.findUniqueOrThrow({ where: { id: codeId } })).usedCount).toBe(1);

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

  it('a user without a code requests access; admin approves; setup works', async () => {
    const a = await admin();
    const u = await signUp('asker');
    expect((await api().post(`${V1}/devices`).set(bearer(u)).send({ pushToken: 'ExponentPushToken[asker-e2e]', platform: 'ios' })).status).toBeLessThan(300);

    let r = await api().post(`${V1}/creator-access/requests`).set(bearer(u)).send({ name: 'Ana Lee', city: 'Washington', socialUrl: 'https://instagram.com/ana', note: 'Food and travel reels.' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const requestId = r.body.data.id as string;
    r = await api().post(`${V1}/creator-access/requests`).set(bearer(u)).send({ name: 'Ana Lee', city: 'Washington' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('REQUEST_PENDING');
    expect((await status(u)).request).toEqual({ status: 'PENDING', reason: null });

    r = await api().get(`${V1}/admin/creator-access-requests?status=PENDING`).set(bearer(a));
    expect(r.body.data.map((x: { id: string }) => x.id)).toContain(requestId);

    r = await api().post(`${V1}/admin/creator-access-requests/${requestId}/approve`).set(bearer(a));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.status).toBe('APPROVED');
    r = await api().post(`${V1}/admin/creator-access-requests/${requestId}/approve`).set(bearer(a));
    expect(r.body.code).toBe('REQUEST_NOT_PENDING');

    expect(await status(u)).toEqual({ required: true, granted: true, request: { status: 'APPROVED', reason: null } });
    await until(() => outbox.some((m) => m.to === u.email && /approved/i.test(m.text)));
    expect(pushes.length).toBeGreaterThan(0);
    expect(await prisma.notification.count({ where: { userId: u.id, type: 'access.approved' } })).toBe(1);

    r = await api().patch(`${V1}/auth/me/role`).set(bearer(u)).send({ role: 'BOTH' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);

    // A declined request keeps the user blocked and shows the reason.
    const v = await signUp('declined');
    r = await api().post(`${V1}/creator-access/requests`).set(bearer(v)).send({ name: 'Bo', city: 'Austin' });
    r = await api().post(`${V1}/admin/creator-access-requests/${r.body.data.id}/decline`).set(bearer(a)).send({ reason: 'Add a portfolio link' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await status(v)).toEqual({ required: true, granted: false, request: { status: 'DECLINED', reason: 'Add a portfolio link' } });
    expect((await api().patch(`${V1}/auth/me/role`).set(bearer(v)).send({ role: 'CREATOR' })).status).toBe(403);
    await until(async () => (await prisma.notification.count({ where: { userId: v.id, type: 'access.declined' } })) === 1);
  });
});
