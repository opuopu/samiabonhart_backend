import { describe, expect, it } from 'vitest';
import { admin, api, bearer, bookWithCard, client, HOUR, idem, prisma, readyCreator, V1 } from './helpers';

describe('journey g: delete account is blocked by an open booking, then allowed', () => {
  it('refuses with OPEN_BOOKING, then deletes and ends the sessions', async () => {
    const creator = await readyCreator('keeper', { adminUser: await admin() });
    const c = await client('leaver');
    const b = await bookWithCard(c, creator.offerId, new Date(Date.now() + 72 * HOUR));
    expect((await api().post(`${V1}/bookings/${b.id}/accept`).set(bearer(creator)).set('Idempotency-Key', idem())).status).toBe(200);

    let r = await api().delete(`${V1}/users/me`).set(bearer(c)).send({ password: 'wrong-password' });
    expect(r.status).toBe(403);
    r = await api().delete(`${V1}/users/me`).set(bearer(c)).send({ password: 'correct-horse-9' });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('OPEN_BOOKING');

    expect((await api().post(`${V1}/bookings/${b.id}/creator-cancel`).set(bearer(creator)).set('Idempotency-Key', idem())).status).toBe(200);

    r = await api().delete(`${V1}/users/me`).set(bearer(c)).send({ password: 'correct-horse-9', reason: 'moving away' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ deleted: true, hasActiveSubscription: false, subscriptionTier: null, storeSubscription: false });

    // Old token and refresh token stop working; the email can no longer log in.
    expect((await api().get(`${V1}/auth/me`).set(bearer(c))).status).toBe(401);
    expect((await api().post(`${V1}/auth/refresh-token`).set('x-client', 'mobile').send({ refreshToken: c.refreshToken })).status).toBe(401);
    expect((await api().post(`${V1}/auth/login`).send({ email: c.email, password: 'correct-horse-9' })).status).toBe(401);

    // Money records stay, personal data is gone.
    const u = await prisma.user.findUniqueOrThrow({ where: { id: c.id } });
    expect(u.deletedAt).not.toBeNull();
    expect(u.email).not.toBe(c.email);
    expect(await prisma.ledgerEntry.count({ where: { bookingId: b.id } })).toBeGreaterThan(0);
  });
});
