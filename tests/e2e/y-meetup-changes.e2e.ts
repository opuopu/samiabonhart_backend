import { describe, expect, it } from 'vitest';
import { admin, api, bearer, client, fakeStripe, HOUR, personaWebhook, prisma, readyCreator, stripeWebhook, TUser, V1 } from './helpers';
import { buyPlus } from './plus';

async function member(tag: string) {
  const u = await client(tag);
  await buyPlus(u);
  const r = await api().post(`${V1}/verification/session`).set(bearer(u)).send({});
  await personaWebhook(r.body.data.inquiryId, 'approved');
  return u;
}

describe('journey y: the host moves a booked meetup', () => {
  it('people see it on the map, one cancels late with all the money back, blocked people see nothing', async () => {
    const a = await admin();
    const host = await readyCreator('host', { adminUser: a });
    await buyPlus(host);
    let r = await api().post(`${V1}/meetups`).set(bearer(host)).send({
      title: 'Golden hour photo walk', placeText: 'Lincoln Memorial steps', lat: 38.8893, lng: -77.0502, startsAt: new Date(Date.now() + 48 * HOUR).toISOString(), capacity: 4, priceCents: 2000,
    });
    const id = r.body.data.id as string;
    await api().patch(`${V1}/admin/meetups/${id}/approval`).set(bearer(a)).send({ approved: true });
    const ann = await member('ann');
    const ben = await member('ben');

    const pay = async (u: TUser) => {
      expect((await api().put(`${V1}/meetups/${id}/rsvp`).set(bearer(u))).status).toBe(201);
      const pi = [...fakeStripe.intents.values()].find((x) => x.metadata.userId === u.id)!;
      fakeStripe.authorize(pi.id);
      await stripeWebhook('payment_intent.amount_capturable_updated', { id: pi.id, object: 'payment_intent', amount_capturable: 2000 });
      return pi.id;
    };
    const pi = await pay(ann);

    r = await api().patch(`${V1}/meetups/${id}`).set(bearer(host)).send({ placeText: 'Navy Yard park', lat: 38.8765, lng: -77.0041 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ approved: true, lat: 38.88, lng: -77 });
    expect((await api().patch(`${V1}/meetups/${id}`).set(bearer(ann)).send({ title: 'Not mine' })).status).toBe(404);

    // The search point moved with it, and "Anywhere" is accepted.
    for (const q of ['lat=38.8765&lng=-77.0041&radiusMi=1', 'lat=34.05&lng=-118.24&radiusMi=12500']) {
      r = await api().get(`${V1}/meetups?${q}`).set(bearer(ben));
      expect(r.body.data.items).toMatchObject([{ id, lat: 38.88, lng: -77 }]);
    }

    await prisma.favorite.create({ data: { userId: ben.id, creatorId: host.profileId } });
    r = await api().get(`${V1}/meetups/${id}`).set(bearer(ben));
    expect(r.body.data.attendees).toMatchObject([{ userId: ann.id, isCreator: false, creatorId: null, following: false }]);

    // Close to the start, where a cancel normally gives nothing back.
    await prisma.meetup.update({ where: { id }, data: { startsAt: new Date(Date.now() + 5 * HOUR) } });
    r = await api().patch(`${V1}/meetups/${id}`).set(bearer(host)).send({ startsAt: new Date(Date.now() + 72 * HOUR).toISOString() });
    expect([r.status, r.body.code]).toEqual([409, 'MEETUP_TOO_SOON']);
    expect((await api().delete(`${V1}/meetups/${id}/rsvp`).set(bearer(ann))).body.data.refundCents).toBe(2000);
    expect((await api().delete(`${V1}/meetups/${id}/rsvp`).set(bearer(ann))).body.data.refundCents).toBe(0);
    expect(fakeStripe.intent(pi).refundedCents).toBe(2000);

    await prisma.block.create({ data: { blockerId: ben.id, blockedId: host.id } });
    expect((await api().get(`${V1}/meetups?lat=38.88&lng=-77`).set(bearer(ben))).body.data.items).toEqual([]);
    expect((await api().get(`${V1}/meetups/${id}`).set(bearer(ben))).status).toBe(404);
    expect((await api().put(`${V1}/meetups/${id}/rsvp`).set(bearer(ben))).status).toBe(404);
  });

  it('two people after the last seat: one gets it', async () => {
    const host = await client('hostess');
    const m = await prisma.meetup.create({ data: { hostId: host.id, title: 'Coffee and reels', placeText: 'Shaw', approved: true, startsAt: new Date(Date.now() + 9 * HOUR), capacity: 1 } });
    const people = await Promise.all([member('cleo'), member('dora')]);
    const res = await Promise.all(people.map((u) => api().put(`${V1}/meetups/${m.id}/rsvp`).set(bearer(u))));
    expect(res.map((x) => x.status).sort()).toEqual([201, 409]);
  });
});
