import { randomUUID } from 'crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// A small storage: the real code lists and deletes here.
const store = vi.hoisted(() => ({ keys: new Set<string>(), down: false }));
vi.mock('../../src/modules/Upload/upload.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  s3: () => ({
    send: async (command: { constructor: { name: string }; input: { Prefix: string; Delete: { Objects: { Key: string }[] } } }) => {
      if (store.down) throw new Error('storage is down');
      if (command.constructor.name === 'ListObjectsV2Command') return { Contents: [...store.keys].filter((k) => k.startsWith(command.input.Prefix)).map((Key) => ({ Key })) };
      if (command.constructor.name === 'DeleteObjectsCommand') command.input.Delete.Objects.forEach((o) => store.keys.delete(o.Key));
      return {};
    },
  }),
}));

import { runStudioFileCleanup } from '../../src/jobs/studioJobs';
import { runStudioAccountFiles, runStudioClientPurge, runStudioRecordExpiry, yearsBefore } from '../../src/jobs/studioRetentionJobs';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { emptyStudioFolder } from '../../src/modules/Studio/studio.account';
import { api, bearer, HOUR, prisma, signUp, TUser, uniqueEmail, V1 } from './helpers';

type TMaker = TUser & { creatorId: string };
const DAY = 24 * HOUR;
const S = `${V1}/studio`;
const ago = (days: number) => new Date(Date.now() - days * DAY);

async function maker(name: string): Promise<TMaker> {
  const u = await signUp(name);
  await prisma.user.update({ where: { id: u.id }, data: { role: 'CREATOR' } });
  const c = await prisma.creatorProfile.create({ data: { userId: u.id, displayName: name } });
  await prisma.subscription.create({ data: { userId: u.id, tier: 'STUDIO', product: 'makora_studio_monthly', period: 'MONTHLY', status: 'ACTIVE', store: 'APPLE' } });
  return { ...u, creatorId: c.id };
}
const addClient = (m: TMaker, extra: object = {}) =>
  prisma.studioClient.create({ data: { creatorId: m.creatorId, name: 'Ivy Stone', email: uniqueEmail('ivy'), phone: '555-0101', company: 'Stone Co', notes: 'prefers mornings', ...extra } });
const addInvoice = (m: TMaker, clientId: string, at: Date, extra: object = {}) =>
  prisma.studioInvoice.create({
    data: {
      creatorId: m.creatorId, clientId, status: 'PAID', number: randomUUID().slice(0, 8), totalCents: 5000, paidCents: 5000, createdAt: at, sentAt: at, paidAt: at, publicToken: randomUUID(),
      fromSnapshot: { businessName: 'Ruth Photo' }, toSnapshot: { clientName: 'Ivy Stone', clientCompany: 'Stone Co', clientEmail: 'ivy@stone.co' },
      lines: { create: { description: 'Photo day', unitPriceCents: 5000 } },
      payments: { create: { kind: 'FULL', method: 'MANUAL', status: 'SUCCEEDED', amountCents: 5000, netCents: 5000, paidAt: at, createdAt: at } }, ...extra,
    } as never,
  });
const addContract = async (m: TMaker, clientId: string, at: Date) => {
  const c = await prisma.studioContract.create({
    data: { creatorId: m.creatorId, clientId, title: 'Shoot', templateKey: 'RETAINER', status: 'SIGNED', bodyText: 'The text', signerName: 'Ivy Stone', publicToken: randomUUID(), sentAt: at, decidedAt: at, signedMailAt: at },
  });
  const signedKey = `studio/${m.creatorId}/contracts/${c.id}/signed.pdf`;
  store.keys.add(signedKey);
  return prisma.studioContract.update({ where: { id: c.id }, data: { signedKey } });
};
const deleteAccount = async (m: TMaker) => {
  const r = await api().delete(`${V1}/users/me`).set(bearer(m)).send({ password: 'correct-horse-9' });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const keysOf = (m: TMaker) => [...store.keys].filter((k) => k.startsWith(`studio/${m.creatorId}/`));

beforeAll(async () => {
  process.env.S3_BUCKET = 'e2e-bucket';
  await prisma.businessRule.update({ where: { key: 'STUDIO_ENABLED' }, data: { value: true } });
  clearBusinessRuleCache();
});
beforeEach(() => {
  store.down = false;
});

describe('files of a deleted account', () => {
  it('a failed removal is done again by the job; signed contracts stay, other creators too', async () => {
    const [m, other] = [await maker('ruth'), await maker('ines')];
    const c = await addClient(m);
    const contract = await addContract(m, c.id, ago(3));
    const invoice = await addInvoice(m, c.id, ago(3));
    store.keys.add(`studio/${m.creatorId}/photo.jpg`).add(`studio/${m.creatorId}/invoices/x.pdf`).add(`studio/${m.creatorId}/contracts/${randomUUID()}/sent-1.pdf`);
    store.keys.add(`studio/${other.creatorId}/photo.jpg`);
    await expect(emptyStudioFolder(m.creatorId)).rejects.toThrow(/not deleted/);

    store.down = true;
    await deleteAccount(m);
    expect(keysOf(m)).toHaveLength(4);
    const later = new Date(Date.now() + 2 * HOUR);
    expect(await runStudioAccountFiles(later)).toBe(0);
    expect(await prisma.studioRemoval.count({ where: { creatorId: m.creatorId, triedAt: { not: null } } })).toBe(1);
    store.down = false;
    // Too early for the last look: an upload may still land.
    expect(await runStudioAccountFiles()).toBe(0);
    expect(await runStudioAccountFiles(later)).toBe(1);
    expect(await runStudioAccountFiles(later)).toBe(0);
    expect(keysOf(m)).toEqual([contract.signedKey]);
    expect(keysOf(other)).toHaveLength(1);

    for (const path of [`invoice/${invoice.publicToken}`, `contract/${contract.publicToken}`, `contract/${contract.publicToken}/pdf`]) expect((await api().get(`${V1}/public/studio/${path}`)).status, path).toBe(404);
    expect((await api().get(`${S}/invoices/${invoice.id}`).set(bearer(m))).status).toBe(401);
    expect((await api().get(`${S}/invoices/${invoice.id}`).set(bearer(other))).status).toBe(404);
    expect((await api().get(`${S}/contracts/${contract.id}`).set(bearer(other))).status).toBe(404);
  });

  it('a deposit keeps the name of who paid it, a request without money does not', async () => {
    const m = await maker('tara');
    const service = await prisma.studioService.create({ data: { creatorId: m.creatorId, name: 'Portrait', durationMin: 60, priceCents: 9000 } });
    const request = (name: string, status: 'SUCCEEDED' | 'FAILED') => prisma.studioBookingRequest.create({
      data: {
        creatorId: m.creatorId, serviceId: service.id, serviceName: 'Portrait', durationMin: 60, priceCents: 9000, name, email: uniqueEmail('guest'), message: 'call me', startsAt: ago(1), expiresAt: ago(2),
        status: 'ACCEPTED', publicToken: randomUUID(), payments: { create: { kind: 'BOOKING_DEPOSIT', method: 'MANUAL', status, amountCents: 900 } },
      },
    });
    await request('Paula Finch', 'SUCCEEDED');
    await request('Nils Berg', 'FAILED');
    await deleteAccount(m);
    const left = await prisma.studioBookingRequest.findMany({ where: { creatorId: m.creatorId }, orderBy: { name: 'asc' } });
    expect(left.map((r) => [r.name, r.email, r.message])).toEqual([['Deleted client', '', ''], ['Paula Finch', '', '']]);
  });
});

describe('records after 7 years', () => {
  it('removes old records of deleted accounts only, counted from the last thing that happened', async () => {
    const cut = yearsBefore(new Date(), 7).getTime();
    const [old, young] = [new Date(cut - HOUR), new Date(cut + HOUR)];
    const [gone, active] = [await maker('olga'), await maker('pia')];
    const c = await addClient(gone);
    const oldClient = await addClient(gone);
    const payment = (extra: object) => ({ payments: { create: { kind: 'FULL', method: 'CARD', status: 'SUCCEEDED', amountCents: 5000, paidAt: old, createdAt: old, ...extra } } });
    const removed = [await addInvoice(gone, oldClient.id, old), await addContract(gone, oldClient.id, old)];
    const kept = [
      await addInvoice(gone, c.id, young),
      await addInvoice(gone, c.id, old, payment({ paidAt: young })),
      await addInvoice(gone, c.id, old, payment({ refundedCents: 100, refundLog: [{ at: young.toISOString(), amountCents: 100 }] })),
      await addContract(gone, c.id, young),
    ];
    const own = await addClient(active);
    const activeRows = [await addInvoice(active, own.id, old), await addContract(active, own.id, old)];
    await deleteAccount(gone);

    // Nobody can set the rule below what the legal text promises.
    await prisma.businessRule.update({ where: { key: 'STUDIO_RECORD_KEEP_YEARS' }, data: { value: 0 } });
    clearBusinessRuleCache();
    store.down = true;
    expect(await runStudioRecordExpiry()).toBe(1);
    store.down = false;
    expect(await runStudioRecordExpiry()).toBe(1);
    expect(await runStudioRecordExpiry()).toBe(0);

    const ids = async (creatorId: string) => [
      ...(await prisma.studioInvoice.findMany({ where: { creatorId }, select: { id: true } })), ...(await prisma.studioContract.findMany({ where: { creatorId }, select: { id: true } })),
    ].map((r) => r.id).sort();
    expect(await ids(gone.creatorId)).toEqual(kept.map((r) => r.id).sort());
    expect(await ids(active.creatorId)).toEqual(activeRows.map((r) => r.id).sort());
    expect(await prisma.studioPayment.count({ where: { invoiceId: removed[0].id } })).toBe(0);
    expect(keysOf(gone)).toEqual([(kept[3] as { signedKey: string | null }).signedKey]);
    expect(keysOf(active)).toHaveLength(1);
    expect((await prisma.studioClient.findMany({ where: { creatorId: gone.creatorId } })).map((x) => x.id)).toEqual([c.id]);
  });

  it('29 February is never early', () => {
    expect(yearsBefore(new Date('2028-02-29T10:00:00Z'), 7).toISOString()).toBe('2021-02-28T10:00:00.000Z');
    expect(yearsBefore(new Date('2034-01-02T10:00:00Z'), 7).toISOString()).toBe('2027-01-02T10:00:00.000Z');
  });
});

describe('a deleted client', () => {
  it('loses the contact details before day 30; the records stay readable', async () => {
    const m = await maker('vida');
    const call = (method: 'get' | 'post' | 'delete', path: string, body?: object) => api()[method](`${S}${path}`).set(bearer(m)).send(body);
    const c = await addClient(m);
    const invoice = await addInvoice(m, c.id, ago(40));
    const contract = await addContract(m, c.id, ago(40));
    const back = await addClient(m);
    await addInvoice(m, back.id, ago(40));
    // Never cleared: archived without a deletion, a Makora client, and a client who is still there.
    const archived = await addClient(m, { archivedAt: ago(60) });
    const active = await addClient(m);
    const guest = await signUp('guest');
    const makora = await addClient(m, { source: 'MAKORA', makoraUserId: guest.id, email: null, phone: null });

    for (const id of [c.id, back.id, makora.id]) expect((await call('delete', `/clients/${id}`)).body.data).toEqual({ id, archived: true });
    const row = (id: string) => prisma.studioClient.findUniqueOrThrow({ where: { id } });
    const first = (await row(c.id)).deletedAt as Date;
    await call('delete', `/clients/${c.id}`);
    expect((await row(c.id)).deletedAt).toEqual(first);
    expect((await row(makora.id)).deletedAt).toBeNull();
    // Added again in time: the same client, no longer deleted.
    expect((await call('post', '/clients', { name: 'Ivy Stone', email: back.email as string })).body.data.id).toBe(back.id);

    const on = (days: number) => new Date(first.getTime() + days * DAY);
    expect(await runStudioClientPurge(on(28.9))).toBe(0);
    expect((await row(c.id)).phone).toBe('555-0101');
    expect(await runStudioClientPurge(on(29))).toBe(1);
    expect(await runStudioClientPurge(on(30))).toBe(0);
    expect(await row(c.id)).toMatchObject({ name: 'Ivy Stone', email: null, phone: null, company: null, notes: '' });
    for (const x of [back, archived, active, makora]) expect(await row(x.id), x.id).toMatchObject({ company: 'Stone Co', notes: 'prefers mornings', email: x.email });

    const i = await call('get', `/invoices/${invoice.id}`);
    expect(i.body.data).toMatchObject({ clientName: 'Ivy Stone', totalCents: 5000, lines: [{ description: 'Photo day' }] });
    expect((await call('get', `/contracts/${contract.id}`)).body.data).toMatchObject({ clientName: 'Ivy Stone', signerName: 'Ivy Stone', status: 'SIGNED' });
    expect((await api().get(`${V1}/public/studio/invoice/${invoice.publicToken}`)).body.data.clientName).toBe('Ivy Stone');
  });
});

describe('deleted files', () => {
  it('are gone before day 30 is over, tried again after a failure, in any number', async () => {
    const m = await maker('wanda');
    const deletedAt = new Date();
    const on = (days: number) => new Date(deletedAt.getTime() + days * DAY);
    const files = Array.from({ length: 201 }, () => ({ creatorId: m.creatorId, name: 'a.pdf', mime: 'application/pdf', sizeBytes: 9, status: 'READY' as const, storageKey: `studio/${m.creatorId}/${randomUUID()}.pdf` }));
    files.forEach((f) => store.keys.add(f.storageKey));
    await prisma.studioFile.createMany({ data: files.map((f, i) => ({ ...f, deletedAt: i ? deletedAt : null })) });
    const left = () => prisma.studioFile.count({ where: { creatorId: m.creatorId } });

    expect(await runStudioFileCleanup(on(28.9))).toBe(0);
    store.down = true;
    expect(await runStudioFileCleanup(on(29))).toBe(0);
    expect(await left()).toBe(201);
    store.down = false;
    // A rule above 30 days is not used.
    await prisma.businessRule.update({ where: { key: 'STUDIO_FILE_KEEP_DAYS' }, data: { value: 365 } });
    clearBusinessRuleCache();
    expect(await runStudioFileCleanup(on(29.5))).toBe(200);
    expect(await runStudioFileCleanup(on(30))).toBe(0);
    expect([await left(), keysOf(m)]).toEqual([1, [files[0].storageKey]]);
  });
});
