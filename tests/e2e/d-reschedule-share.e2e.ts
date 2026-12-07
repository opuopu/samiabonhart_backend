import { describe, expect, it } from 'vitest';
import { admin, api, bearer, bookWithCard, client, HOUR, idem, readyCreator, V1 } from './helpers';

describe('journey d: reschedule accept, share link public view', () => {
  it('moves the session time and shares a safe public view', async () => {
    const creator = await readyCreator('resched', { adminUser: await admin() });
    const c = await client('resched-client');
    const b = await bookWithCard(c, creator.offerId, new Date(Date.now() + 72 * HOUR));
    let r = await api().post(`${V1}/bookings/${b.id}/accept`).set(bearer(creator)).set('Idempotency-Key', idem());
    expect(r.status).toBe(200);

    const proposed = new Date(Date.now() + 96 * HOUR);
    proposed.setUTCMilliseconds(0);
    r = await api().post(`${V1}/bookings/${b.id}/reschedule`).set(bearer(c)).send({ proposedStart: proposed.toISOString() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    // Only one open request; the asker cannot answer their own.
    expect((await api().post(`${V1}/bookings/${b.id}/reschedule`).set(bearer(creator)).send({ proposedStart: proposed.toISOString() })).status).toBe(409);
    expect((await api().post(`${V1}/bookings/${b.id}/reschedule/accept`).set(bearer(c))).status).toBe(403);
    r = await api().get(`${V1}/bookings/${b.id}/reschedule`).set(bearer(creator));
    expect(r.body.data).toMatchObject({ mine: false });

    r = await api().post(`${V1}/bookings/${b.id}/reschedule/accept`).set(bearer(creator));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    r = await api().get(`${V1}/bookings/${b.id}`).set(bearer(c));
    expect(new Date(r.body.data.startsAt).toISOString()).toBe(proposed.toISOString());
    expect((await api().get(`${V1}/bookings/${b.id}/reschedule`).set(bearer(c))).body.data).toBeNull();

    // Share link: same link twice, public view has no place, price or code.
    r = await api().post(`${V1}/bookings/${b.id}/share`).set(bearer(c));
    expect(r.status).toBe(200);
    const { token, url } = r.body.data;
    expect(url).toContain(token);
    expect((await api().post(`${V1}/bookings/${b.id}/share`).set(bearer(creator))).body.data.token).toBe(token);
    const stranger = await client('resched-stranger');
    expect((await api().post(`${V1}/bookings/${b.id}/share`).set(bearer(stranger))).status).toBe(403);

    r = await api().get(`${V1}/bookings/shared/${token}`);
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body.data).toMatchObject({ creator: { firstName: 'resched' }, status: 'ACCEPTED', city: 'Washington' });
    expect(new Date(r.body.data.startsAt).toISOString()).toBe(proposed.toISOString());
    const raw = JSON.stringify(r.body);
    for (const secret of ['Union Station', '6000', b.sessionCode, c.email, creator.email]) expect(raw).not.toContain(secret);

    r = await api().delete(`${V1}/bookings/${b.id}/share`).set(bearer(c));
    expect(r.status).toBe(200);
    expect((await api().get(`${V1}/bookings/shared/${token}`)).status).toBe(404);
  });
});
