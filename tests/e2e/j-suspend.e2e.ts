import { describe, expect, it } from 'vitest';
import { admin, api, bearer, client, prisma, readyCreator, signUp, V1 } from './helpers';

const PASSWORD = 'correct-horse-9';
const login = (email: string) => api().post(`${V1}/auth/login`).set('x-client', 'mobile').send({ email, password: PASSWORD });

describe('journey j: suspend and restore an account', () => {
  it('locks the person out, hides the creator, then restores both', async () => {
    const a = await admin();
    const c = await readyCreator('suspended');
    const url = `${V1}/admin/users/${c.id}`;
    const status = async () => (await prisma.creatorProfile.findUniqueOrThrow({ where: { id: c.profileId } })).status;
    expect(await status()).toBe('APPROVED');

    // A reason is required.
    expect((await api().post(`${url}/suspend`).set(bearer(a)).send({ reason: ' ' })).status).toBe(400);
    let r = await api().post(`${url}/suspend`).set(bearer(a)).send({ reason: 'Checking a report' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);

    // The open session, the refresh token and a new login are all refused.
    expect((await api().get(`${V1}/auth/me`).set(bearer(c))).status).toBe(401);
    expect((await api().post(`${V1}/auth/refresh-token`).set('x-client', 'mobile').send({ refreshToken: c.refreshToken })).status).toBe(401);
    r = await login(c.email);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('ACCOUNT_SUSPENDED');
    // Someone without the password does not learn that the account is suspended.
    expect((await api().post(`${V1}/auth/login`).send({ email: c.email, password: 'wrong-password-1' })).status).toBe(401);

    // Clients no longer see the profile.
    const viewer = await client('viewer');
    const handle = (await prisma.user.findUniqueOrThrow({ where: { id: c.id } })).handle;
    expect((await api().get(`${V1}/profiles/${handle}`).set(bearer(viewer))).status).toBe(404);
    expect(await status()).toBe('SUSPENDED');

    r = await api().get(`${V1}/admin/users?state=suspended&q=${encodeURIComponent(c.email)}`).set(bearer(a));
    expect(r.body.data.map((u: { id: string }) => u.id)).toEqual([c.id]);
    expect((await api().post(`${url}/suspend`).set(bearer(a)).send({ reason: 'Again' })).status).toBe(409);

    r = await api().post(`${url}/restore`).set(bearer(a));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await login(c.email)).status).toBe(200);
    expect(await status()).toBe('APPROVED');
    expect((await api().post(`${url}/restore`).set(bearer(a))).status).toBe(409);

    const log = await prisma.auditLog.findMany({ where: { target: `user:${c.id}` }, orderBy: { at: 'asc' } });
    expect(log.map((l) => l.action)).toEqual(['USER_SUSPEND', 'USER_RESTORE']);
  });

  it('is for admins only, never for staff accounts, and does not approve a new creator', async () => {
    const a = await admin();
    const u = await signUp('plain');
    const suspend = (by: typeof a, id: string) => api().post(`${V1}/admin/users/${id}/suspend`).set(bearer(by)).send({ reason: 'Test' });
    expect((await suspend(u, a.id)).status).toBe(403);
    expect((await suspend(a, a.id)).status).toBe(400);

    const support = await admin();
    await prisma.adminUser.update({ where: { email: support.email }, data: { role: 'SUPPORT' } });
    expect((await suspend(support, u.id)).status).toBe(403);

    await prisma.creatorProfile.create({ data: { userId: u.id, displayName: 'New', skills: [], languages: [], gear: [] } });
    expect((await suspend(a, u.id)).status).toBe(200);
    expect((await api().post(`${V1}/admin/users/${u.id}/restore`).set(bearer(a))).status).toBe(200);
    expect((await prisma.creatorProfile.findUniqueOrThrow({ where: { userId: u.id } })).status).toBe('DRAFT');
  });
});
