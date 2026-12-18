import { beforeAll, describe, expect, it } from 'vitest';
import { runExpiry } from '../../src/jobs/bookingJobs';
import {
  admin, api, bearer, bookWithCard, client, expectLedgerBalanced, fakeStripe, holdCard, HOUR, idem, prisma, readyCreator, sum, TCreator, TUser, V1,
} from './helpers';

let creator: TCreator;
const accept = async (id: string) => {
  const r = await api().post(`${V1}/bookings/${id}/accept`).set(bearer(creator)).set('Idempotency-Key', idem());
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const cancel = (c: TUser, id: string) => api().post(`${V1}/bookings/${id}/cancel`).set(bearer(c)).set('Idempotency-Key', idem());
const credit = async (c: TUser) => (await api().get(`${V1}/credits`).set(bearer(c))).body.data.balanceCents as number;
const lines = async (bookingId: string, kind: string) => sum(await prisma.ledgerEntry.findMany({ where: { bookingId, kind: kind as never } }));

beforeAll(async () => {
  creator = await readyCreator('canceller', { adminUser: await admin() });
});

describe('journey c: cancel and refund tiers, expiry', () => {
  it('before accept: card hold is voided, nothing charged', async () => {
    const c = await client('c-before');
    const b = await bookWithCard(c, creator.offerId, new Date(Date.now() + 72 * HOUR));
    const q = await api().get(`${V1}/bookings/${b.id}/cancel-quote`).set(bearer(c));
    expect(q.body.data).toMatchObject({ tier: 'BEFORE_ACCEPT', toCardCents: 6000, platformFeeCents: 0, toCreatorCents: 0 });
    const r = await cancel(c, b.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.tier).toBe('BEFORE_ACCEPT');
    expect(fakeStripe.intent(b.paymentIntentId).status).toBe('canceled');
    expect(fakeStripe.refunds.filter((x) => x.paymentIntentId === b.paymentIntentId)).toEqual([]);
    const { inCents } = await expectLedgerBalanced(b.id);
    expect(inCents).toBe(0);
  });

  it('early (48 h or more before): Makora credit minus the service fee', async () => {
    const c = await client('c-early');
    const b = await bookWithCard(c, creator.offerId, new Date(Date.now() + 72 * HOUR));
    await accept(b.id);
    const q = await api().get(`${V1}/bookings/${b.id}/cancel-quote`).set(bearer(c));
    expect(q.body.data).toMatchObject({ tier: 'EARLY', toCardCents: 0, toCreditCents: 5400, platformFeeCents: 600, toCreatorCents: 0 });
    const r = await cancel(c, b.id);
    expect(r.body.data).toMatchObject({ tier: 'EARLY', toCreditCents: 5400 });
    expect(await credit(c)).toBe(5400);
    expect(fakeStripe.intent(b.paymentIntentId).refundedCents).toBe(0);
    await expectLedgerBalanced(b.id);
    expect(await lines(b.id, 'CREDIT_ISSUE')).toBe(5400);

    // The credit pays most of the next booking; the expiry job gives it back and voids the card part.
    const b2 = await api().post(`${V1}/bookings`).set(bearer(c)).set('Idempotency-Key', idem()).send({
      offerId: creator.offerId, startsAt: new Date(Date.now() + 72 * HOUR).toISOString(), whereKind: 'CREATOR_SPOT', agree: true, useCredit: true,
    });
    expect(b2.status, JSON.stringify(b2.body)).toBe(201);
    expect(b2.body.data).toMatchObject({ cardCents: 600, creditCents: 5400 });
    expect(await credit(c)).toBe(0);
    const id2 = b2.body.data.booking.id as string;
    const pi2 = (await prisma.booking.findUniqueOrThrow({ where: { id: id2 } })).paymentIntentId as string;
    await holdCard(pi2);

    expect(await runExpiry(new Date())).toBe(0);
    expect(await runExpiry(new Date(Date.now() + 25 * HOUR))).toBe(1);
    expect(await runExpiry(new Date(Date.now() + 25 * HOUR))).toBe(0);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: id2 } })).status).toBe('EXPIRED');
    expect(await credit(c)).toBe(5400);
    expect(fakeStripe.intent(pi2).status).toBe('canceled');
    await expectLedgerBalanced(id2);
  });

  it('late (inside 48 h): half back to the card, creator gets the rest less the fee', async () => {
    const c = await client('c-late');
    const b = await bookWithCard(c, creator.offerId, new Date(Date.now() + 10 * HOUR));
    await accept(b.id);
    const r = await cancel(c, b.id);
    expect(r.body.data).toMatchObject({ tier: 'LATE', toCardCents: 3000, toCreditCents: 0, platformFeeCents: 300, toCreatorCents: 2700 });
    expect(fakeStripe.intent(b.paymentIntentId).refundedCents).toBe(3000);
    const { inCents, outCents } = await expectLedgerBalanced(b.id);
    expect([inCents, outCents]).toEqual([6000, 6000]);
    expect(await lines(b.id, 'TRANSFER')).toBe(2700);
    // A second cancel is refused and refunds nothing more.
    expect((await cancel(c, b.id)).status).toBe(409);
    expect(fakeStripe.intent(b.paymentIntentId).refundedCents).toBe(3000);
  });

  it('creator cancels after accept: full card refund, counted against the creator', async () => {
    const c = await client('c-creator');
    const b = await bookWithCard(c, creator.offerId, new Date(Date.now() + 72 * HOUR));
    await accept(b.id);
    const before = (await prisma.creatorProfile.findUniqueOrThrow({ where: { id: creator.profileId } })).cancelCount;
    const r = await api().post(`${V1}/bookings/${b.id}/creator-cancel`).set(bearer(creator)).set('Idempotency-Key', idem());
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(fakeStripe.intent(b.paymentIntentId).refundedCents).toBe(6000);
    await expectLedgerBalanced(b.id);
    expect(await lines(b.id, 'REFUND')).toBe(6000);
    expect((await prisma.creatorProfile.findUniqueOrThrow({ where: { id: creator.profileId } })).cancelCount).toBe(before + 1);
  });

  it('creator declines: hold voided', async () => {
    const c = await client('c-decline');
    const b = await bookWithCard(c, creator.offerId, new Date(Date.now() + 72 * HOUR));
    const r = await api().post(`${V1}/bookings/${b.id}/decline`).set(bearer(creator)).set('Idempotency-Key', idem());
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(fakeStripe.intent(b.paymentIntentId).status).toBe('canceled');
    await expectLedgerBalanced(b.id);
  });

  it('expiry job: unanswered card request expires, hold voided, client may book again', async () => {
    const c = await client('c-expire');
    const b = await bookWithCard(c, creator.offerId, new Date(Date.now() + 72 * HOUR));
    expect(await runExpiry(new Date(Date.now() + 25 * HOUR))).toBe(1);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('EXPIRED');
    expect(fakeStripe.intent(b.paymentIntentId).status).toBe('canceled');
    await expectLedgerBalanced(b.id);
    await bookWithCard(c, creator.offerId, new Date(Date.now() + 72 * HOUR));
  });
});
