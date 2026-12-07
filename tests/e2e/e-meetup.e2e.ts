import { describe, expect, it } from 'vitest';
import { settleSeats } from '../../src/modules/SeatPayment/seatPayment.service';
import { admin, api, bearer, client, fakeStripe, HOUR, personaWebhook, prisma, readyCreator, stripeWebhook, sum, TUser, V1 } from './helpers';
import { buyPlus } from './plus';

async function verifiedPlusMember(tag: string) {
  const u = await client(tag);
  await buyPlus(u);
  const r = await api().post(`${V1}/verification/session`).set(bearer(u)).send({});
  await personaWebhook(r.body.data.inquiryId, 'approved');
  return u;
}

async function paySeat(u: TUser, meetupId: string) {
  const r = await api().put(`${V1}/meetups/${meetupId}/rsvp`).set(bearer(u));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body.data).toMatchObject({ paymentPending: true, amountCents: 2000 });
  const pi = [...fakeStripe.intents.values()].find((x) => x.metadata.eventId === meetupId && x.metadata.userId === u.id)!;
  fakeStripe.authorize(pi.id);
  const w = await stripeWebhook('payment_intent.amount_capturable_updated', { id: pi.id, object: 'payment_intent', amount_capturable: 2000 });
  expect(w.body.applied).toBe(true);
  return pi.id;
}

describe('journey e: paid meetup seat, member leaves, host cancels, refunds', () => {
  it('charges seats, refunds everyone on host cancel, keeps the ledger even', async () => {
    const a = await admin();
    const host = await readyCreator('host', { adminUser: a });
    await buyPlus(host);
    let r = await api().post(`${V1}/meetups`).set(bearer(host)).send({
      title: 'Golden hour photo walk', placeText: 'Lincoln Memorial steps', lat: 38.8893, lng: -77.0502,
      startsAt: new Date(Date.now() + 72 * HOUR).toISOString(), capacity: 5, priceCents: 2000,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const meetupId = r.body.data.id as string;

    const m1 = await verifiedPlusMember('member1');
    // Not listed and not joinable before admin approval.
    expect((await api().put(`${V1}/meetups/${meetupId}/rsvp`).set(bearer(m1))).status).toBe(404);
    r = await api().patch(`${V1}/admin/meetups/${meetupId}/approval`).set(bearer(a)).send({ approved: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    r = await api().get(`${V1}/meetups?lat=38.9&lng=-77.03`).set(bearer(m1));
    expect(r.body.data.items.map((x: { id: string }) => x.id)).toContain(meetupId);

    const pi1 = await paySeat(m1, meetupId);
    expect(fakeStripe.intent(pi1).capturedCents).toBe(2000);
    r = await api().get(`${V1}/meetups/${meetupId}`).set(bearer(m1));
    expect(r.body.data.myRsvp).toMatchObject({ paymentStatus: 'PAID', amountCents: 2000 });
    expect(r.body.data.going).toBe(1);

    // A second member pays, then leaves early: full refund.
    const m2 = await verifiedPlusMember('member2');
    const pi2 = await paySeat(m2, meetupId);
    r = await api().delete(`${V1}/meetups/${meetupId}/rsvp`).set(bearer(m2));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.refundCents).toBe(2000);
    expect(fakeStripe.intent(pi2).refundedCents).toBe(2000);

    // Host cancels: member 1 gets everything back; running it again refunds nothing more.
    r = await api().delete(`${V1}/meetups/${meetupId}`).set(bearer(host));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ cancelled: true, refundCents: 2000, people: 1 });
    expect(fakeStripe.intent(pi1).refundedCents).toBe(2000);
    r = await api().delete(`${V1}/meetups/${meetupId}`).set(bearer(host));
    expect(r.body.data.refundCents).toBe(0);
    expect(fakeStripe.intent(pi1).refundedCents).toBe(2000);
    expect((await api().put(`${V1}/meetups/${meetupId}/rsvp`).set(bearer(m1))).status).toBe(404);

    // Ledger: per seat, charged == refunded; nothing to settle to the host.
    const seatLines = await prisma.ledgerEntry.findMany({ where: { idempotencyKey: { startsWith: `meetup:${meetupId}:` } } });
    expect(sum(seatLines.filter((l) => l.kind === 'CHARGE'))).toBe(4000);
    expect(sum(seatLines.filter((l) => l.kind === 'REFUND'))).toBe(4000);
    expect(await settleSeats(new Date(Date.now() + 73 * HOUR))).toBe(0);
  });
});
