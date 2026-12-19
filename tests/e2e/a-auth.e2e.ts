import { describe, expect, it } from 'vitest';
import { api, lastCode, prisma, uniqueEmail, V1 } from './helpers';

describe('journey a: email sign-up with code, login, refresh, logout', () => {
  it('works end to end and rotates refresh tokens', async () => {
    const email = uniqueEmail('client');
    const password = 'correct-horse-9';

    let r = await api().post(`${V1}/auth/signup`).send({ email, password });
    expect(r.status).toBeLessThan(300);

    // Not verified yet: login is refused.
    r = await api().post(`${V1}/auth/login`).send({ email, password });
    expect(r.status).toBe(403);

    // Wrong code is refused, the mailed one works.
    const code = lastCode(email);
    r = await api().post(`${V1}/auth/verify-email`).send({ email, code: code === '000000' ? '111111' : '000000' });
    expect(r.status).toBe(400);
    r = await api().post(`${V1}/auth/verify-email`).set('x-client', 'mobile').send({ email, code });
    expect(r.status).toBe(200);
    expect(r.body.data.accessToken).toBeTruthy();
    // A code works once.
    expect((await api().post(`${V1}/auth/verify-email`).send({ email, code })).status).toBe(400);

    r = await api().post(`${V1}/auth/login`).send({ email, password: 'wrong-password' });
    expect(r.status).toBe(401);
    r = await api().post(`${V1}/auth/login`).set('x-client', 'mobile').send({ email, password });
    expect(r.status).toBe(200);
    const { accessToken, refreshToken } = r.body.data;
    expect(refreshToken).toBeTruthy();

    r = await api().get(`${V1}/auth/me`).set('Authorization', `Bearer ${accessToken}`);
    expect(r.status).toBe(200);
    expect(r.body.data.email).toBe(email);

    // Web clients get the refresh token only as an httpOnly cookie.
    const web = await api().post(`${V1}/auth/login`).send({ email, password });
    expect(web.body.data.refreshToken).toBeUndefined();
    expect(String(web.headers['set-cookie'])).toMatch(/refreshToken=.*HttpOnly/i);

    r = await api().post(`${V1}/auth/refresh-token`).set('x-client', 'mobile').send({ refreshToken });
    expect(r.status).toBe(200);
    const rotated = r.body.data.refreshToken as string;
    expect(rotated).not.toBe(refreshToken);

    // Sent again at once, the old token still works: the answer with the new one may have been lost.
    const again = await api().post(`${V1}/auth/refresh-token`).set('x-client', 'mobile').send({ refreshToken });
    expect(again.status).toBe(200);
    await prisma.refreshToken.updateMany({ where: { revokedAt: { not: null } }, data: { revokedAt: new Date(Date.now() - 31_000) } });

    // Re-using the old refresh token is theft: the whole family is revoked.
    r = await api().post(`${V1}/auth/refresh-token`).set('x-client', 'mobile').send({ refreshToken });
    expect(r.status).toBe(401);
    r = await api().post(`${V1}/auth/refresh-token`).set('x-client', 'mobile').send({ refreshToken: rotated });
    expect(r.status).toBe(401);

    // Fresh login, then logout ends that session.
    r = await api().post(`${V1}/auth/login`).set('x-client', 'mobile').send({ email, password });
    const second = r.body.data.refreshToken as string;
    r = await api().post(`${V1}/auth/logout`).send({ refreshToken: second });
    expect(r.status).toBe(200);
    r = await api().post(`${V1}/auth/refresh-token`).set('x-client', 'mobile').send({ refreshToken: second });
    expect(r.status).toBe(401);

    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.emailVerifiedAt).not.toBeNull();
    expect(user.passwordHash).toMatch(/^\$2[aby]\$/); // bcrypt (ADR-0002)
  });
});
