import { describe, expect, it } from 'vitest';
import { admin, api, bearer, bookWithCard, client, fakeStripe, HOUR, idem, prisma, readyCreator, stripeWebhook, V1 } from './helpers';

describe('journey s: a tip that is not paid can be changed', () => {
  it('never leaves two payable payments, also with two requests at once, and a paid tip is closed', async () => {
    const maker = await readyCreator('tipped', { adminUser: await admin() });
    const c = await client('tipper');
    const { id: bookingId } = await bookWithCard(c, maker.offerId, new Date(Date.now() + 72 * HOUR));
    await prisma.booking.update({ where: { id: bookingId }, data: { status: 'RELEASED', releasedAt: new Date() } });
    const r = await api().post(`${V1}/reviews`).set(bearer(c)).send({ bookingId, rating: 5 });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);

    const tip = (tipCents: number) => api().post(`${V1}/payments/tips`).set(bearer(c)).set('Idempotency-Key', idem()).send({ bookingId, tipCents });
    const open = () => [...fakeStripe.intents.values()].filter((i) => i.metadata.kind === 'tip' && i.status !== 'canceled');
    const review = () => prisma.review.findFirstOrThrow({ where: { bookingId } });

    expect((await tip(500)).status).toBe(200);
    const both = await Promise.all([tip(1000), tip(2000), tip(1000)]);
    expect(both.map((x) => x.status)).toEqual([200, 200, 200]);
    expect(open()).toHaveLength(1);
    expect(open()[0]).toMatchObject({ id: (await review()).tipPaymentIntentId, amount: (await review()).tipCents });

    const pi = open()[0];
    pi.status = 'succeeded';
    pi.capturedCents = pi.amount;
    expect((await tip(700)).body.code).toBe('TIP_ALREADY_PAID');
    await stripeWebhook('payment_intent.succeeded', { id: pi.id, amount: pi.amount, amount_received: pi.amount, currency: 'usd', metadata: pi.metadata });
    const rows = await prisma.ledgerEntry.findMany({ where: { bookingId, kind: 'TIP' } });
    expect(rows.map((x) => x.amountCents)).toEqual([pi.amount]);
    const seen = (await api().get(`${V1}/bookings/${bookingId}`).set(bearer(c))).body.data.myReview;
    expect(seen).toMatchObject({ tipPaid: true, tipOpen: false, canAddTip: false, tipCents: pi.amount });
  });
});
