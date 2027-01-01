import { beforeAll, describe, expect, it } from 'vitest';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { admin, api, bearer, bookWithCard, client, HOUR, idem, prisma, readyCreator, TCreator, TUser, V1 } from './helpers';

const DAY = 24 * HOUR;
const TITLE = 'Dentist, private';
const NOT_FREE = 'The creator is not free at this time any more';
// The creator works on Mondays, 09:00 to 17:00 in New York. At least four days ahead.
const monday = (() => {
  const d = new Date(Date.now() + 4 * DAY);
  while (d.getUTCDay() !== 1) d.setTime(d.getTime() + DAY);
  return d.toISOString().slice(0, 10);
})();

let maker: TCreator;
let other: TCreator;
let ann: TUser;

const slots = async (c: TCreator): Promise<string[]> => {
  const r = await api().get(`${V1}/creators/${c.id}/availability?date=${monday}`).set(bearer(ann));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(JSON.stringify(r.body)).not.toContain('Dentist');
  return r.body.data.slots;
};
const block = (c: TCreator, startsAt: string, minutes: number) =>
  prisma.studioEvent.create({ data: { creatorId: c.profileId, title: TITLE, startsAt: new Date(startsAt), endsAt: new Date(Date.parse(startsAt) + minutes * 60_000) } });
const ask = (u: TUser, c: TCreator, startsAt: string) =>
  api().post(`${V1}/bookings`).set(bearer(u)).set('Idempotency-Key', idem()).send({ offerId: c.offerId, startsAt, whereKind: 'MY_LOCATION', placeText: 'Union Station, main hall', agree: true });
const refused = (r: { status: number; body: { message: string } }, message = NOT_FREE) => {
  expect([r.status, r.body.message], JSON.stringify(r.body)).toEqual([409, message]);
  expect(JSON.stringify(r.body)).not.toContain('Dentist');
};

const rule = async (value: boolean) => {
  await prisma.businessRule.update({ where: { key: 'STUDIO_ENABLED' }, data: { value } });
  clearBusinessRuleCache();
};

beforeAll(async () => {
  await rule(true);
  const a = await admin();
  maker = await readyCreator('mona', { adminUser: a });
  other = await readyCreator('otto', { adminUser: a });
  ann = await client('ann');
});

describe('a time taken in Studio is taken on Makora', () => {
  it('the slot is hidden, booking it is refused, and deleting the event frees it', async () => {
    const all = await slots(maker);
    expect(all).toHaveLength(16);
    const e = await block(maker, all[4], 60);
    expect(await slots(maker)).toEqual(all.filter((_, i) => i !== 4 && i !== 5));
    expect(await slots(other)).toEqual(all);

    const before = await prisma.booking.count();
    for (const i of [3, 4, 5]) refused(await ask(ann, maker, all[i])); // one hour, so 3 runs into the event
    expect(await prisma.booking.count()).toBe(before);

    // Right after it, and the same time with somebody else, are fine.
    const ben = await client('ben');
    const cas = await client('cas');
    expect((await ask(ben, maker, all[6])).status).toBe(201);
    expect((await ask(cas, other, all[4])).status).toBe(201);

    await prisma.studioEvent.delete({ where: { id: e.id } });
    expect(await slots(maker)).toContain(all[4]);
    expect((await ask(ann, maker, all[4])).status).toBe(201);
  });

  it('a request that still waits blocks nothing; an accepted one does', async () => {
    const time = (await slots(maker))[0];
    const service = await prisma.studioService.create({ data: { creatorId: maker.profileId, name: 'Call', durationMin: 30, priceCents: 1_000 } });
    const req = await prisma.studioBookingRequest.create({
      data: {
        creatorId: maker.profileId, serviceId: service.id, serviceName: 'Call', durationMin: 30, priceCents: 1_000, name: 'Lena Ford', email: 'lena@e2e.test',
        startsAt: new Date(time), status: 'PENDING', publicToken: 'r'.repeat(43), expiresAt: new Date(time),
      },
    });
    expect(await slots(maker)).toContain(time);
    await prisma.subscription.create({ data: { userId: maker.id, tier: 'STUDIO', status: 'ACTIVE', product: 'studio_monthly', period: 'MONTHLY', store: 'APPLE' } });
    const r = await api().post(`${V1}/studio/requests/${req.id}/accept`).set(bearer(maker));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await slots(maker)).not.toContain(time);
  });

  it('Studio switched off: own events free the time, an accepted client booking keeps it', async () => {
    const all = await slots(maker);
    const own = all[all.length - 2];
    await block(maker, own, 30);
    const taken = await prisma.studioEvent.findFirstOrThrow({ where: { creatorId: maker.profileId, source: 'BOOKING_REQUEST' } });
    expect(await slots(maker)).not.toContain(own);
    await rule(false);
    try {
      const off = await slots(maker);
      expect(off).toContain(own);
      expect(off).not.toContain(taken.startsAt.toISOString());
      const [gil, hal] = [await client('gil'), await client('hal')];
      refused(await ask(gil, maker, taken.startsAt.toISOString()));
      expect((await ask(hal, maker, own)).status).toBe(201);
    } finally {
      await rule(true);
    }
  });

  it('a new time over an event is refused, also when the event came after the proposal', async () => {
    const dora = await client('dora');
    const b = await bookWithCard(dora, other.offerId, new Date(Date.now() + 72 * HOUR));
    const post = (u: TUser, path: string, body = {}) => api().post(`${V1}/bookings/${b.id}${path}`).set(bearer(u)).set('Idempotency-Key', idem()).send(body);
    expect((await post(other, '/accept')).status).toBe(200);
    const at = (h: number) => new Date(Math.ceil((Date.now() + h * HOUR) / HOUR) * HOUR).toISOString();
    const startsAt = async () => (await prisma.booking.findUniqueOrThrow({ where: { id: b.id } })).startsAt.toISOString();
    const first = await startsAt();

    await block(other, at(480), 60);
    refused(await post(dora, '/reschedule', { proposedStart: at(480) }));
    refused(await post(other, '/reschedule', { proposedStart: at(480) }), 'You already have something at this time');
    expect(await prisma.rescheduleRequest.count({ where: { bookingId: b.id } })).toBe(0);

    // The creator proposes a free time, then fills it: the client cannot take it any more.
    expect((await post(other, '/reschedule', { proposedStart: at(500) })).status).toBe(201);
    await block(other, at(500), 30);
    refused(await post(dora, '/reschedule/accept'));
    expect(await startsAt()).toBe(first);
    expect((await post(dora, '/reschedule/decline')).status).toBe(200);

    // The other way round the creator decides.
    expect((await post(dora, '/reschedule', { proposedStart: at(520) })).status).toBe(201);
    await block(other, at(520), 30);
    expect((await post(other, '/reschedule/accept')).status).toBe(200);
    expect(await startsAt()).toBe(at(520));
  });

  it('a request that was sent before the event can still be accepted by the creator', async () => {
    const eli = await client('eli');
    const start = new Date(Date.now() + 90 * HOUR);
    const b = await bookWithCard(eli, maker.offerId, start);
    await block(maker, start.toISOString(), 60);
    expect((await api().post(`${V1}/bookings/${b.id}/accept`).set(bearer(maker)).set('Idempotency-Key', idem())).status).toBe(200);
  });

  it('a chat offer over an event cannot be sent or accepted', async () => {
    const fay = await client('fay');
    const b = await bookWithCard(fay, other.offerId, new Date(Date.now() + 100 * HOUR));
    await api().post(`${V1}/bookings/${b.id}/accept`).set(bearer(other)).set('Idempotency-Key', idem());
    const startsAt = new Date(Date.now() + 200 * HOUR).toISOString();
    const row = { title: 'Extra hour', details: 'One more hour', durationMin: 60, priceCents: 5_000 };
    const id = crypto.randomUUID();
    await prisma.offer.create({ data: { id, creatorId: other.profileId, title: row.title, mode: 'FORME', durationMin: 60, priceCents: 5_000, kind: 'CHAT', active: false } as never });
    await prisma.chatOffer.create({
      data: { id, creatorId: other.profileId, clientId: fay.id, bookingId: b.id, ...row, format: 'IN_PERSON', startsAt: new Date(startsAt), expiresAt: new Date(Date.now() + DAY) } as never,
    });
    const e = await block(other, startsAt, 60);
    const accept = () => api().post(`${V1}/chat-offers/${id}/accept`).set(bearer(fay)).set('Idempotency-Key', idem()).send({ agree: true });
    refused(await accept());
    await prisma.studioEvent.delete({ where: { id: e.id } });
    const r = await accept();
    expect(r.body.message).not.toBe(NOT_FREE);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  });
});
