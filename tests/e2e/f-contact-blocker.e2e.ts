import { describe, expect, it } from 'vitest';
import { admin, api, bearer, bookWithCard, client, HOUR, idem, prisma, readyCreator, V1 } from './helpers';

describe('journey f: contact blocker violations add an automatic strike', () => {
  it('blocks the text, counts violations and issues a warning on the third', async () => {
    const creator = await readyCreator('chatty', { adminUser: await admin() });
    const c = await client('chatty-client');
    const b = await bookWithCard(c, creator.offerId, new Date(Date.now() + 72 * HOUR));
    expect((await api().post(`${V1}/bookings/${b.id}/accept`).set(bearer(creator)).set('Idempotency-Key', idem())).status).toBe(200);

    let r = await api().post(`${V1}/messages/threads/${b.id}`).set(bearer(c)).send({ body: 'See you at the main entrance' });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);

    for (const text of ['text me on 202 555 0147', 'my email is me@example.com']) {
      r = await api().post(`${V1}/messages/threads/${b.id}`).set(bearer(c)).send({ body: text });
      expect(r.status).toBe(422);
      expect(r.body.data.reasons.length).toBeGreaterThan(0);
    }
    r = await api().get(`${V1}/strikes/summary`).set(bearer(c));
    expect(r.body.data).toMatchObject({ strikeCount: 0, violationCount: 2, violationsUntilNextStrike: 1 });

    // Third hit, this time in the bio (server side, R8).
    r = await api().patch(`${V1}/me`).set(bearer(c)).send({ bio: 'DM me on instagram @shoot.with.me' });
    expect(r.status).toBe(400);

    r = await api().get(`${V1}/strikes/summary`).set(bearer(c));
    expect(r.body.data).toMatchObject({ strikeCount: 1, level: 'WARNING', violationCount: 3 });
    const stored = await prisma.message.findMany({ where: { bookingId: b.id, senderId: c.id } });
    expect(stored.map((m) => m.body)).toEqual(['See you at the main entrance']);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: c.id } })).bio).not.toContain('instagram');
    const sources = (await prisma.violation.findMany({ where: { userId: c.id } })).map((v) => v.source).sort();
    expect(sources).toEqual(['BIO', 'CHAT', 'CHAT']);
  });
});
