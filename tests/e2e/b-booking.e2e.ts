import { describe, expect, it } from 'vitest';
import { runPayouts } from '../../src/jobs/bookingJobs';
import {
  admin, api, bearer, client, expectLedgerBalanced, fakeStripe, HOUR, idem, mediaUrl, prisma, readyCreator, stripeWebhook, sum, V1,
} from './helpers';

describe('journey b: creator setup, discovery, card booking, delivery, release, tip, payout', () => {
  it('runs the whole happy path with balanced money', async () => {
    const a = await admin();
    const creator = await readyCreator('maker', { adminUser: a });

    // Setup is complete and the creator is in the admin queue history as approved.
    let r = await api().get(`${V1}/creator/setup-checklist`).set(bearer(creator));
    expect(r.body.data.done).toBe(true);
    r = await api().get(`${V1}/verification/status`).set(bearer(creator));
    expect(r.body.data).toMatchObject({ status: 'VERIFIED', blueCheck: true });

    // Client discovers by radius and goal.
    const c = await client('buyer', 38.9, -77.03);
    const find = (q: string) => api().get(`${V1}/creators?lat=38.9&lng=-77.03&${q}`).set(bearer(c));
    r = await find('radiusMi=10&goal=REEL');
    expect(r.status).toBe(200);
    expect(r.body.data.creators.map((x: { id: string }) => x.id)).toEqual([creator.id]);
    const found = r.body.data.creators[0];
    expect(found.lat).toBe(38.95); // rounded, never exact
    expect(found.fromPriceCents).toBe(6000);
    expect((await find('radiusMi=10&goal=BIZ')).body.data.creators).toEqual([]);
    expect((await find('radiusMi=1&goal=REEL')).body.data.creators).toEqual([]);
    r = await api().get(`${V1}/search?q=maker&lat=38.9&lng=-77.03&goal=REEL`).set(bearer(c));
    expect(r.body.data.creators).toHaveLength(1);

    // Book with card. A double tap with the same Idempotency-Key makes one booking.
    const key = idem();
    const startsAt = new Date(Date.now() + 72 * HOUR);
    const body = { offerId: creator.offerId, startsAt: startsAt.toISOString(), whereKind: 'MY_LOCATION', placeText: 'Union Station, main hall', agree: true };
    r = await api().post(`${V1}/bookings`).set(bearer(c)).set('Idempotency-Key', key).send(body);
    expect(r.status).toBe(201);
    const again = await api().post(`${V1}/bookings`).set(bearer(c)).set('Idempotency-Key', key).send(body);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.data.booking.id).toBe(r.body.data.booking.id);
    expect(await prisma.booking.count()).toBe(1);
    const bookingId = r.body.data.booking.id as string;
    expect(r.body.data).toMatchObject({ cardCents: 6000, creditCents: 0 });
    expect(r.body.data.clientSecret).toBeTruthy();
    const pi = (await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).paymentIntentId as string;

    // The creator does not see the request until Stripe confirms the hold.
    r = await api().get(`${V1}/bookings?as=creator`).set(bearer(creator));
    expect(r.body.data).toEqual([]);
    expect((await api().get(`${V1}/bookings/${bookingId}`).set(bearer(creator))).status).toBe(404);
    // Accept before the hold fails too.
    expect((await api().post(`${V1}/bookings/${bookingId}/accept`).set(bearer(creator))).status).toBe(404);

    fakeStripe.authorize(pi);
    r = await stripeWebhook('payment_intent.amount_capturable_updated', { id: pi, object: 'payment_intent', amount_capturable: 6000 });
    expect(r.body.applied).toBe(true);
    r = await api().get(`${V1}/bookings?as=creator`).set(bearer(creator));
    expect(r.body.data.map((b: { id: string }) => b.id)).toEqual([bookingId]);
    expect(r.body.data[0].sessionCode).toBeUndefined();
    expect(r.body.data[0].placeText).toBeNull(); // exact place only after accept

    r = await api().post(`${V1}/bookings/${bookingId}/accept`).set(bearer(creator)).set('Idempotency-Key', idem());
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(fakeStripe.intent(pi).capturedCents).toBe(6000);
    r = await api().get(`${V1}/bookings/${bookingId}`).set(bearer(creator));
    expect(r.body.data.placeText).toBe('Union Station, main hall');

    // Three days ahead is too early to leave. The start then comes close: 90 minutes is fine to leave, not to check in.
    const leave = () => api().post(`${V1}/bookings/${bookingId}/on-the-way`).set(bearer(creator));
    const checkIn = (c4: string) => api().post(`${V1}/bookings/${bookingId}/check-in`).set(bearer(creator)).send({ code: c4 });
    const startsIn = (minutes: number) =>
      prisma.booking.update({ where: { id: bookingId }, data: { startsAt: new Date(Date.now() + minutes * 60_000) } });
    r = await leave();
    expect([r.status, r.body.code]).toEqual([409, 'ON_THE_WAY_TOO_EARLY']);
    await startsIn(90);
    r = await leave();
    expect(r.status, JSON.stringify(r.body)).toBe(200);

    const code = (await api().get(`${V1}/bookings/${bookingId}`).set(bearer(c))).body.data.sessionCode as string;
    const wrong = code === '0000' ? '1111' : '0000';
    // An early try is refused and does not count as a wrong code.
    r = await checkIn(wrong);
    expect([r.status, r.body.code]).toEqual([409, 'CHECK_IN_TOO_EARLY']);
    await startsIn(30);
    r = await checkIn(wrong);
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/2 tries left/);
    r = await checkIn(code);
    expect(r.status, JSON.stringify(r.body)).toBe(200);

    // Only the creator's own delivery uploads are taken.
    r = await api().post(`${V1}/bookings/${bookingId}/deliver`).set(bearer(creator)).send({ files: [{ fileUrl: 'https://cdn.example.test/work/1.jpg' }] });
    expect(r.status).toBe(400);
    const fileUrl = mediaUrl(creator, 'delivery');
    r = await api().post(`${V1}/bookings/${bookingId}/deliver`).set(bearer(creator)).send({ files: [{ fileUrl }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // Files stay locked for the client until release.
    r = await api().get(`${V1}/bookings/${bookingId}`).set(bearer(c));
    expect(r.body.data.status).toBe('DELIVERED');
    expect(r.body.data.deliveries[0].fileUrl).toBeNull();

    r = await api().post(`${V1}/bookings/${bookingId}/approve`).set(bearer(c)).set('Idempotency-Key', idem());
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    r = await api().get(`${V1}/bookings/${bookingId}`).set(bearer(c));
    expect(r.body.data.status).toBe('RELEASED');
    expect(r.body.data.deliveries[0].fileUrl).toBe(fileUrl);

    // Review with a tip, then pay the tip.
    r = await api().post(`${V1}/reviews`).set(bearer(c)).set('Idempotency-Key', idem()).send({ bookingId, rating: 5, tipCents: 500 });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    r = await api().post(`${V1}/payments/tips`).set(bearer(c)).set('Idempotency-Key', idem()).send({ bookingId });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.amountCents).toBe(500);
    const tipPi = [...fakeStripe.intents.values()].find((x) => x.metadata.kind === 'tip')!;
    fakeStripe.authorize(tipPi.id);
    const tipEvent = { id: tipPi.id, object: 'payment_intent', amount: 500, amount_received: 500, currency: 'usd', metadata: tipPi.metadata };
    r = await stripeWebhook('payment_intent.succeeded', tipEvent);
    expect(r.body.applied).toBe(true);
    // Stripe retries with a new event id: nothing is written twice.
    r = await stripeWebhook('payment_intent.succeeded', tipEvent);
    expect(r.body.applied).toBe(false);
    expect((await api().post(`${V1}/payments/tips`).set(bearer(c)).send({ bookingId })).status).toBe(409);

    // Ledger: per booking, money in equals money out.
    const { lines, inCents, outCents } = await expectLedgerBalanced(bookingId);
    expect(inCents).toBe(6500);
    expect(outCents).toBe(6500);
    const of = (k: string) => lines.filter((l) => l.kind === k);
    expect(sum(of('CHARGE'))).toBe(6000);
    expect(sum(of('PLATFORM_FEE'))).toBe(600);
    expect(sum(of('TRANSFER'))).toBe(5900);
    expect(sum(of('TIP'))).toBe(500);

    // Payout job: nothing before the delay, everything after it, once.
    expect(await runPayouts(new Date())).toBe(0);
    const later = new Date(Date.now() + 25 * HOUR);
    expect(await runPayouts(later)).toBe(2);
    expect(await runPayouts(later)).toBe(0);
    const acct = (await prisma.creatorProfile.findUniqueOrThrow({ where: { id: creator.profileId } })).payoutAccountRef;
    expect(fakeStripe.transfers.every((t) => t.destination === acct && t.transferGroup === bookingId)).toBe(true);
    expect(sum(fakeStripe.transfers)).toBe(5900);
    expect((await prisma.ledgerEntry.findMany({ where: { bookingId, kind: 'TRANSFER' } })).every((l) => l.status === 'DONE')).toBe(true);

    // Receipts: both sides, nobody else.
    r = await api().get(`${V1}/payments/receipts`).set(bearer(c));
    expect(r.body.data.map((x: { bookingId: string }) => x.bookingId)).toEqual([bookingId]);
    r = await api().get(`${V1}/payments/receipts/${bookingId}`).set(bearer(c));
    expect(r.status).toBe(200);
    expect(r.body.data.role).toBe('client');
    expect(r.body.data.totals).toMatchObject({ cardCents: 6000, tipCents: 500 });
    r = await api().get(`${V1}/payments/receipts/${bookingId}`).set(bearer(creator));
    expect(r.body.data.totals).toMatchObject({ feeCents: 600, tipCents: 500, payoutCents: 5900, paidOutCents: 5900, scheduledCents: 0 });
    const stranger = await client('stranger');
    expect((await api().get(`${V1}/payments/receipts/${bookingId}`).set(bearer(stranger))).status).toBe(404);

    const done = await prisma.creatorProfile.findUniqueOrThrow({ where: { id: creator.profileId } });
    expect(done.completedCount).toBe(1);
    expect(done.ratingCount).toBe(1);
  });

  it('a verified creator who did not submit is not in the admin approval queue', async () => {
    const a = await admin();
    const { signUp, setRole, personaWebhook, grantCreatorAccess } = await import('./helpers');
    const u = await signUp('queued');
    await grantCreatorAccess(u);
    await setRole(u, 'CREATOR');
    let r = await api().post(`${V1}/creator/me`).set(bearer(u)).send({ displayName: 'Queued Maker', city: 'Washington', skills: ['Video'] });
    const profileId = r.body.data.id as string;
    r = await api().post(`${V1}/verification/session`).set(bearer(u)).send({});
    await personaWebhook(r.body.data.inquiryId, 'approved');
    r = await api().get(`${V1}/admin/verifications`).set(bearer(a));
    expect(r.status).toBe(200);
    expect(r.body.data.map((x: { id: string }) => x.id)).not.toContain(profileId);
  });

  it('a creator who verifies ID before making the profile is still discoverable', async () => {
    const a = await admin();
    const { signUp, setRole, setLocation, personaWebhook, grantCreatorAccess, fillCreatorProfile, connectPayout } = await import('./helpers');
    const u = await signUp('idfirst');
    await grantCreatorAccess(u);
    await setRole(u, 'CREATOR');
    await setLocation(u, 38.95, -77.0);
    let r = await api().post(`${V1}/verification/session`).set(bearer(u)).send({});
    await personaWebhook(r.body.data.inquiryId, 'approved');
    r = await api().post(`${V1}/creator/me`).set(bearer(u)).send({ displayName: 'Id First', city: 'Washington', skills: ['Photo'] });
    expect(r.status).toBeLessThan(300);
    const profileId = r.body.data.id as string;
    await api().post(`${V1}/offers`).set(bearer(u)).send({ title: 'Photos', mode: 'FORME', goals: ['PHOTO'], durationMin: 60, priceCents: 5000 });
    // Photo, bio, portfolio and payout are needed before review (ADR-0014).
    await fillCreatorProfile(u);
    await connectPayout(u, profileId);
    r = await api().post(`${V1}/creator/me/submit`).set(bearer(u));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    r = await api().get(`${V1}/admin/verifications`).set(bearer(a));
    expect(r.body.data.map((x: { id: string }) => x.id)).toContain(profileId);
    r = await api().post(`${V1}/admin/verifications/${profileId}/decision`).set(bearer(a)).send({ decision: 'APPROVE' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const c = await client('idfirst-client', 38.9, -77.03);
    r = await api().get(`${V1}/creators?lat=38.9&lng=-77.03&goal=PHOTO`).set(bearer(c));
    expect(r.body.data.creators.map((x: { id: string }) => x.id)).toEqual([u.id]);
  });
});
