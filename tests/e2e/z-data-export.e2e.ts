import { beforeAll, describe, expect, it, vi } from 'vitest';
import { api, bearer, client, prisma, readyCreator, TCreator, TUser, V1 } from './helpers';

// The copy of somebody's data, made from a real database: everything of their own, nothing of anybody else.

const files = vi.hoisted(() => new Map<string, Buffer>());
vi.mock('../../src/modules/DataExport/dataExport.storage', () => {
  let n = 0;
  return {
    exportStorageOn: () => true,
    newExportKey: (id: string) => `exports/${id}/${++n}.zip`,
    putExport: async (key: string, bytes: Buffer) => void files.set(key, bytes),
    exportLink: async (key: string) => `https://signed.test/${key}`,
    removeExport: async (key: string) => void files.delete(key),
  };
});

import { runDataExports } from '../../src/modules/DataExport/dataExport.service';

/** Every text that belongs to somebody else, or is a secret, holds this word. */
const LEAK = 'LEAK';
const DAY = 86_400_000;
let me: TCreator;
let other: TCreator;
let visitor: TUser;
let bookingId: string;

const makeBooking = (clientId: string, c: TCreator, over: object = {}) =>
  prisma.booking.create({
    data: {
      clientId, creatorId: c.profileId, offerId: c.offerId, offerTitle: 'Reel session', durationMin: 60, startsAt: new Date(), whereKind: 'MY_LOCATION', priceCents: 6000, platformFeeCents: 900,
      creatorCents: 5100, sessionCode: `${LEAK}-code`, shareToken: `${LEAK}-share-${clientId}`, paymentIntentId: `${LEAK}-pi-${clientId}`, expiresAt: new Date(), acceptedAt: new Date(), status: 'RELEASED', ...over,
    },
  });

beforeAll(async () => {
  me = await readyCreator('mia');
  other = await readyCreator('olga');
  visitor = await client('vera');
  await prisma.user.update({
    where: { id: me.id },
    data: { displayName: 'Mia Maker', phone: '+12025550101', stripeCustomerId: `${LEAK}-cus`, appleSub: `${LEAK}-apple`, suspendedReason: `${LEAK} old internal note`, passwordHash: `${LEAK}-hash` },
  });
  await prisma.creatorProfile.update({ where: { id: me.profileId }, data: { payoutAccountRef: `${LEAK}-acct`, declineReason: `${LEAK} staff note` } });
  for (const [u, name] of [[other, 'Olga Other'], [visitor, 'Vera Visitor']] as const) {
    await prisma.user.update({ where: { id: u.id }, data: { displayName: name, phone: u === other ? '+12025550177' : '+12025550188', bio: `${LEAK} bio`, placeName: `${LEAK} street` } });
  }

  const sold = await makeBooking(visitor.id, me, { placeText: `${LEAK} home address`, brief: `${LEAK} client brief` });
  const bought = await makeBooking(me.id, other, { placeText: 'My own garden', brief: 'My own brief' });
  bookingId = bought.id;
  await makeBooking(visitor.id, other, { paymentIntentId: `${LEAK}-pi-x`, shareToken: null, offerTitle: `${LEAK} booking of two others` });
  await prisma.message.createMany({
    data: [
      { bookingId: sold.id, senderId: me.id, body: 'Mine in the chat' }, { bookingId: sold.id, senderId: visitor.id, body: `${LEAK} answer` },
      { bookingId: sold.id, senderId: null, system: true, body: `${LEAK} system` },
    ],
  });
  await prisma.review.createMany({
    data: [
      { bookingId: bought.id, authorId: me.id, subjectId: other.id, rating: 5, chips: [], text: 'I liked it', reply: `${LEAK} reply of the other` },
      { bookingId: sold.id, authorId: visitor.id, subjectId: me.id, rating: 4, chips: [], text: 'Mia was great', reply: 'Thank you Vera' },
      { bookingId: sold.id, authorId: me.id, subjectId: visitor.id, rating: 5, chips: [] },
    ],
  });
  await prisma.ledgerEntry.createMany({
    data: [
      { userId: me.id, kind: 'CHARGE', amountCents: 6000, status: 'DONE', bookingId: bought.id, providerRef: `${LEAK}-ref`, idempotencyKey: `${LEAK}-key` },
      { userId: visitor.id, kind: 'CHARGE', amountCents: 777777, status: 'DONE', bookingId: sold.id },
    ],
  });
  await prisma.creditEntry.create({ data: { userId: me.id, amountCents: 500, reason: `invite:referral:${visitor.id}` } });
  await prisma.notification.create({ data: { userId: me.id, type: 'chat.message', payload: { title: 'Vera Visitor', body: `${LEAK} quoted message`, userId: visitor.id } } });
  await prisma.notification.create({ data: { userId: visitor.id, type: 'booking.accepted', payload: { title: `${LEAK} notice of another` } } });
  await prisma.strike.create({ data: { userId: me.id, level: 'WARNING', reason: `${LEAK} Vera told us` } });
  await prisma.report.create({ data: { reporterId: visitor.id, targetUserId: me.id, reason: `${LEAK} report`, details: `${LEAK} details` } });
  await prisma.violation.create({ data: { userId: me.id, source: 'CHAT', reason: `${LEAK} violation` } });

  const meetup = await prisma.meetup.create({ data: { hostId: me.id, title: 'Mia hosts a walk', placeText: 'Shaw', startsAt: new Date(Date.now() + DAY) } });
  await prisma.meetupRsvp.createMany({ data: [{ meetupId: meetup.id, userId: visitor.id, paymentIntentId: `${LEAK}-seat` }] });
  await prisma.meetupChatMessage.createMany({ data: [{ meetupId: meetup.id, senderId: me.id, body: 'See you there' }, { meetupId: meetup.id, senderId: visitor.id, body: `${LEAK} circle` }] });
  const ticket = await prisma.supportTicket.create({ data: { userId: me.id, subject: 'A question' } });
  await prisma.supportMessage.createMany({ data: [{ ticketId: ticket.id, authorId: me.id, from: 'USER', body: 'My question' }, { ticketId: ticket.id, from: 'SUPPORT', body: `${LEAK} staff answer` }] });

  const studio = { creatorId: me.profileId };
  await prisma.studioProfile.upsert({ where: studio, create: { ...studio, businessName: 'Mia Films', taxIdEnc: `${LEAK}-tax` }, update: { businessName: 'Mia Films', taxIdEnc: `${LEAK}-tax` } });
  const cl = await prisma.studioClient.create({ data: { ...studio, name: 'Carla Client', email: `${LEAK}@client.test`, phone: `${LEAK}-tel`, company: `${LEAK} company`, notes: `${LEAK} about Carla` } });
  await prisma.studioProject.create({ data: { ...studio, clientId: cl.id, name: 'Spring film', notes: `${LEAK} project note` } });
  await prisma.studioInvoice.create({
    data: { ...studio, clientId: cl.id, number: 'M-1', status: 'SENT', totalCents: 12300, publicToken: `${LEAK}-inv`, notes: `${LEAK} to Carla`, toSnapshot: { clientEmail: `${LEAK}@client.test` }, lines: { create: { description: 'Film day', unitPriceCents: 12300 } } },
  });
  await prisma.studioContract.create({
    data: { ...studio, clientId: cl.id, title: 'Usage rights', templateKey: 'USAGE_RIGHTS', publicToken: `${LEAK}-con`, bodyText: `${LEAK} text`, signerName: 'Carla Client', signerIp: `${LEAK}-ip`, signerAgent: `${LEAK}-agent`, fields: { address: `${LEAK} road` } },
  });
  await prisma.studioClient.create({ data: { creatorId: other.profileId, name: `${LEAK} client of Olga` } });
});

/** The stored files of a zip, by name. */
function unzip(zip: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  for (let p = 0; zip.readUInt32LE(p) === 0x04034b50; ) {
    const size = zip.readUInt32LE(p + 22);
    const start = p + 30 + zip.readUInt16LE(p + 26);
    out[zip.subarray(p + 30, start).toString()] = zip.subarray(start, start + size).toString();
    p = start + size;
  }
  return out;
}

describe('journey z: a copy of my data', () => {
  it('holds my own data and nothing of another person, no secret and no staff note', async () => {
    expect((await api().get(`${V1}/users/me/export`)).status).toBe(401);
    let r = await api().post(`${V1}/users/me/export`).set(bearer(me)).send({});
    expect([r.status, r.body.data]).toEqual([202, { status: 'PREPARING' }]);
    expect(await runDataExports()).toBe(1);
    r = await api().get(`${V1}/users/me/export`).set(bearer(me));
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body.data).toMatchObject({ status: 'READY', url: expect.stringContaining(`exports/${me.id}/`) });
    expect((await api().get(`${V1}/users/me/export`).set(bearer(other))).body.data).toEqual({ status: 'NONE', url: null, expiresAt: null });
    expect((await api().post(`${V1}/users/me/export`).set(bearer(me)).send({})).status).toBe(429);

    const copy = unzip([...files.values()][0]);
    expect(Object.keys(copy)).toEqual(['README.txt', 'profile.json', 'bookings.json', 'meetups-and-workshops.json', 'messages.json', 'reviews.json', 'payments.json', 'notifications.json', 'studio.json']);
    const all = Object.values(copy).join('\n');
    const at = all.indexOf(LEAK);
    expect(at < 0 ? '' : all.slice(Math.max(0, at - 120), at + 60)).toBe('');
    for (const secret of [other.id, visitor.id, other.email, visitor.email, '+12025550177', '+12025550188', '777777']) expect(all).not.toContain(secret);
    expect(all).not.toMatch(/passwordHash|stripeCustomerId|idStatus|idVerif|taxId|payoutAccountRef|violation|strike/i);

    for (const own of [me.email, '+12025550101', 'Mia hosts a walk', 'Mine in the chat', 'See you there', 'My question', 'My own garden', 'My own brief', bookingId, 'I liked it', 'Mia was great',
      'Thank you Vera', 'Mia Films', 'Spring film', 'Film day', 'Usage rights', 'M-1']) expect(all, own).toContain(own);
    // Other people by display name only.
    expect(JSON.parse(copy['bookings.json'])).toMatchObject({ asClient: [{ creator: expect.stringContaining('olga') }], asCreator: [{ client: 'Vera Visitor' }] });
    expect(JSON.parse(copy['payments.json']).credits[0].reason).toBe('invite:referral');
  });
});
