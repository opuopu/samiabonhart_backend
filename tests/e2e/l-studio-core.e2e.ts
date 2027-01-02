import { randomUUID } from 'crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Storage is the only thing replaced: what was "uploaded" is set by the test.
const store = vi.hoisted(() => ({ objects: new Map<string, { sizeBytes: number; start: Buffer }>(), removed: [] as string[], folders: [] as string[] }));
vi.mock('../../src/modules/Studio/studio.files.storage', () => ({
  uploadLink: async (key: string, mime: string) => ({ uploadUrl: `https://s3.test/${key}`, headers: { 'Content-Type': mime } }),
  inspectObject: async (key: string) => store.objects.get(key) ?? null,
  downloadLink: async (key: string, f: { inline: boolean }) => `https://s3.test/${key}?inline=${f.inline}`,
  removeObjects: async (keys: string[]) => void store.removed.push(...keys),
  removeCreatorFolder: async (id: string) => store.folders.push(id),
}));

import { runStudioEventReminders, runStudioFileCleanup, runStudioPlanEnded } from '../../src/jobs/studioJobs';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { isMakoraClient } from '../../src/modules/Studio/studio.rules';
import { api, bearer, HOUR, prisma, signUp, TUser, V1 } from './helpers';

type TMaker = TUser & { creatorId: string };
const S = `${V1}/studio`;
const DAY = 24 * HOUR;
const PDF = Buffer.from('%PDF-1.7\n');

const setRule = async (key: string, value: unknown) => {
  await prisma.businessRule.update({ where: { key }, data: { value: value as never } });
  clearBusinessRuleCache();
};
const plan = (userId: string, tier: 'PLUS' | 'STUDIO', periodEnd = new Date(Date.now() + 30 * DAY)) =>
  prisma.subscription.create({ data: { userId, tier, product: `makora_${tier.toLowerCase()}_monthly`, period: 'MONTHLY', status: 'ACTIVE', store: 'APPLE', periodEnd } });

async function maker(name: string, tier?: 'PLUS' | 'STUDIO'): Promise<TMaker> {
  const u = await signUp(name);
  await prisma.user.update({ where: { id: u.id }, data: { role: 'CREATOR' } });
  const c = await prisma.creatorProfile.create({ data: { userId: u.id, displayName: name } });
  if (tier) await plan(u.id, tier);
  return { ...u, creatorId: c.id };
}

async function book(m: TMaker, client: TUser, extra: Record<string, unknown> = {}) {
  const offer = await prisma.offer.create({ data: { creatorId: m.creatorId, title: 'Reel session', mode: 'FORME', durationMin: 60, priceCents: 9000 } as never });
  return prisma.booking.create({
    data: {
      clientId: client.id, creatorId: m.creatorId, offerId: offer.id, offerTitle: 'Reel session', durationMin: 60, status: 'ACCEPTED', acceptedAt: new Date(),
      startsAt: new Date(Date.now() + 2 * DAY), whereKind: 'MY_LOCATION', placeText: 'Union Station', platforms: [], vibes: [], priceCents: 9000, platformFeeCents: 900, creatorCents: 8100,
      sessionCode: '1234', expiresAt: new Date(Date.now() + DAY), ...extra,
    } as never,
  });
}

const call = (u: TUser, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => {
  const r = api()[method](`${S}${path}`).set(bearer(u));
  return body ? r.send(body) : r;
};
const made = async (u: TUser, path: string, body: object) => {
  const r = await call(u, 'post', path, body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data;
};

let nora: TMaker;
let omar: TMaker;

beforeAll(async () => {
  process.env.S3_BUCKET = 'e2e-bucket';
  await setRule('STUDIO_ENABLED', true);
  nora = await maker('nora', 'STUDIO');
  omar = await maker('omar', 'STUDIO');
});
beforeEach(() => {
  store.removed.length = 0;
});

describe('who gets in', () => {
  it('access answers every signed-in user, and the switch hides everything', async () => {
    const guest = await signUp('guest');
    expect((await call(guest, 'get', '/access')).body.data).toEqual({ enabled: true, isStudio: false, readOnly: false, welcomeSeen: false });
    expect((await call(nora, 'get', '/access')).body.data).toEqual({ enabled: true, isStudio: true, readOnly: false, welcomeSeen: false });
    expect((await api().get(`${S}/access`)).status).toBe(401);
    expect((await call(guest, 'get', '/clients')).status).toBe(403);
    await setRule('STUDIO_ENABLED', false);
    expect((await call(guest, 'get', '/access')).body.data.enabled).toBe(false);
    expect((await call(nora, 'get', '/clients')).body.code).toBe('STUDIO_OFF');
    await setRule('STUDIO_ENABLED', true);
  });

  it('Free and Plus creators are blocked from reading and writing', async () => {
    for (const u of [await maker('free'), await maker('plus', 'PLUS')]) {
      for (const p of ['/summary', '/settings', '/clients', '/projects', '/services', '/files', '/calendar?from=2027-01-01&to=2027-01-31']) {
        const r = await call(u, 'get', p);
        expect([r.status, r.body.code], p).toEqual([403, 'STUDIO_REQUIRED']);
      }
      expect((await call(u, 'post', '/clients', { name: 'A', email: 'a@b.co' })).body.code).toBe('STUDIO_REQUIRED');
      expect((await call(u, 'patch', '/settings', { welcomeSeen: true })).body.code).toBe('STUDIO_REQUIRED');
    }
  });

  it('an ended plan can read but not change, and is told once', async () => {
    const u = await maker('ended', 'STUDIO');
    const c = await made(u, '/clients', { name: 'Lena Park', email: 'lena@park.co' });
    await runStudioPlanEnded();
    const told = () => prisma.notification.count({ where: { userId: u.id, type: 'studio.plan_ended' } });
    expect(await told()).toBe(0);
    // In the days of grace everything works and nothing is told.
    const ended = (days: number) => prisma.subscription.updateMany({ where: { userId: u.id }, data: { status: 'EXPIRED', periodEnd: new Date(Date.now() - days * DAY), graceFrom: new Date(Date.now() - days * DAY) } });
    await ended(6.9);
    expect((await call(u, 'get', '/access')).body.data).toMatchObject({ isStudio: true, readOnly: false });
    expect((await call(u, 'patch', `/clients/${c.id}`, { company: 'Park Co' })).status).toBe(200);
    await runStudioPlanEnded();
    expect(await told()).toBe(0);
    // No days of grace and past its date, but maybe only renewing late: closed now, told a day later.
    await prisma.subscription.updateMany({ where: { userId: u.id }, data: { status: 'ACTIVE', periodEnd: new Date(Date.now() - HOUR), graceFrom: null } });
    expect((await call(u, 'get', '/access')).body.data).toMatchObject({ isStudio: false, readOnly: true });
    expect((await call(u, 'get', `/clients/${c.id}`)).status).toBe(200);
    for (const [m, p, b] of [['post', '/clients', { name: 'B', email: 'b@b.co' }], ['patch', `/clients/${c.id}`, { name: 'B' }], ['delete', `/clients/${c.id}`, {}], ['post', '/files/presign', {}]] as const) {
      expect((await call(u, m, p, b)).body.code, p).toBe('STUDIO_REQUIRED');
    }
    await runStudioPlanEnded();
    expect(await told()).toBe(0);
    await ended(7.1);
    await runStudioPlanEnded();
    await runStudioPlanEnded();
    expect(await told()).toBe(1);
    // Renewed, then ended again: a new notice.
    await prisma.subscription.updateMany({ where: { userId: u.id }, data: { status: 'ACTIVE', periodEnd: new Date(Date.now() + DAY), graceFrom: new Date(Date.now() + DAY) } });
    await runStudioPlanEnded();
    await prisma.subscription.updateMany({ where: { userId: u.id }, data: { status: 'CANCELLED', graceFrom: null } });
    await runStudioPlanEnded();
    expect(await told()).toBe(2);
  });
});

describe("another creator's ids", () => {
  it('answer 404 on every route and as a link', async () => {
    const client = await made(omar, '/clients', { name: 'Iris Vale', email: 'iris@vale.co' });
    const project = await made(omar, '/projects', { clientId: client.id, name: 'Lookbook' });
    const times = { startsAt: new Date(Date.now() + DAY).toISOString(), endsAt: new Date(Date.now() + DAY + HOUR).toISOString() };
    const event = await made(omar, '/events', { title: 'Call', ...times });
    const service = await made(omar, '/services', { name: 'Portraits', durationMin: 60, priceCents: 20000 });
    const file = await prisma.studioFile.create({ data: { creatorId: omar.creatorId, name: 'a.pdf', mime: 'application/pdf', sizeBytes: 9, storageKey: `studio/${omar.creatorId}/${randomUUID()}.pdf`, status: 'READY' } });
    const invoice = await prisma.studioInvoice.create({ data: { creatorId: omar.creatorId, clientId: client.id } });
    const contract = await prisma.studioContract.create({ data: { creatorId: omar.creatorId, clientId: client.id, title: 'T', templateKey: 'OWN_PDF' } });

    for (const p of [`/clients/${client.id}`, `/projects/${project.id}`, `/events/${event.id}`, `/files/${file.id}/url`]) expect((await call(nora, 'get', p)).status, p).toBe(404);
    for (const p of [`/clients/${client.id}`, `/projects/${project.id}`, `/events/${event.id}`, `/services/${service.id}`]) {
      expect((await call(nora, 'patch', p, { name: 'Mine now', title: 'Mine now' })).status, p).toBe(404);
      expect((await call(nora, 'delete', p)).status, p).toBe(404);
    }
    expect((await call(nora, 'delete', `/files/${file.id}`)).status).toBe(404);
    expect((await call(nora, 'post', `/files/${file.id}/complete`)).status).toBe(404);
    expect((await call(nora, 'patch', '/settings', { logoFileId: file.id })).status).toBe(404);

    const own = await made(nora, '/projects', { clientId: (await made(nora, '/clients', { name: 'Theo', email: 'theo@lane.co' })).id, name: 'Menu photos' });
    expect((await call(nora, 'post', '/projects', { clientId: client.id, name: 'X' })).status).toBe(404);
    expect((await call(nora, 'patch', `/projects/${own.id}`, { clientId: client.id })).status).toBe(404);
    expect((await call(nora, 'post', '/events', { title: 'X', clientId: client.id, ...times })).status).toBe(404);
    for (const link of [{ clientId: client.id }, { projectId: project.id }, { invoiceId: invoice.id }, { contractId: contract.id }]) {
      expect((await call(nora, 'post', '/files/presign', { name: 'a.pdf', mime: 'application/pdf', sizeBytes: 9, ...link })).status, JSON.stringify(link)).toBe(404);
    }
    expect((await call(nora, 'get', `/files?clientId=${client.id}`)).body.data).toEqual([]);
    expect((await prisma.studioClient.findUniqueOrThrow({ where: { id: client.id } })).name).toBe('Iris Vale');
  });
});

describe('clients', () => {
  it('Makora clients come from accepted bookings, once, without email or phone; R1', async () => {
    const m = await maker('rhea', 'STUDIO');
    const [ana, ben, cy, dee] = [await signUp('ana'), await signUp('ben'), await signUp('cy'), await signUp('dee')];
    await prisma.user.update({ where: { id: ana.id }, data: { displayName: 'Ana Reyes', phone: '+15550001111' } });
    const b = await book(m, ana);
    await book(m, ana, { status: 'RELEASED' });
    await book(m, ben, { status: 'REQUESTED', acceptedAt: null });
    await book(m, dee, { status: 'DECLINED', acceptedAt: null });
    await Promise.all([call(m, 'get', '/clients'), call(m, 'get', '/clients'), call(m, 'get', '/summary')]);
    const list = await call(m, 'get', '/clients');
    expect(list.body.data).toEqual([expect.objectContaining({ name: 'Ana Reyes', email: null, phone: null, source: 'MAKORA', sessionCount: 2 })]);
    expect(JSON.stringify(list.body)).not.toContain(ana.email);
    expect(list.body.meta.total).toBe(1);
    const id = list.body.data[0].id;
    expect((await call(m, 'patch', `/clients/${id}`, { email: ana.email })).body.code).toBe('STUDIO_MAKORA_CLIENT');
    expect((await call(m, 'get', `/clients?q=${encodeURIComponent(ana.email)}`)).body.data).toEqual([]);

    const own = (email: string) => ({ source: 'OWN' as const, makoraUserId: null, email });
    expect(await isMakoraClient(m.creatorId, { source: 'MAKORA', makoraUserId: ana.id, email: null })).toBe(true);
    expect(await isMakoraClient(m.creatorId, own(ana.email.toUpperCase()))).toBe(true);
    expect(await isMakoraClient(m.creatorId, own(ben.email))).toBe(true); // still waiting for an answer
    expect(await isMakoraClient(m.creatorId, own(dee.email))).toBe(false); // never accepted
    expect(await isMakoraClient(m.creatorId, own(cy.email))).toBe(false); // on Makora, never booked this creator
    expect(await isMakoraClient(nora.creatorId, own(ana.email))).toBe(false); // booked someone else
    expect(await isMakoraClient(m.creatorId, own(ana.email.replace('.', '_')))).toBe(false); // "_" is no wildcard

    const at = b.startsAt.getTime();
    const cal = await call(m, 'get', `/calendar?from=${new Date(at - HOUR).toISOString()}&to=${new Date(at + HOUR).toISOString()}`);
    expect(cal.body.data).toHaveLength(2);
    expect(cal.body.data[0]).toMatchObject({ kind: 'BOOKING', title: 'Reel session', clientId: id, clientName: 'Ana Reyes', place: 'Union Station' });

    // Removed means hidden, and the next sync does not bring them back.
    expect((await call(m, 'delete', `/clients/${id}`)).body.data.archived).toBe(true);
    expect((await call(m, 'get', '/clients')).body.data).toEqual([]);
  });

  it('same email once, also on a double tap; import skips what it cannot use; removing keeps what was sent', async () => {
    const m = await maker('kai', 'STUDIO');
    const both = await Promise.all([1, 2].map(() => call(m, 'post', '/clients', { name: 'Mia Cole', email: 'Mia@Cole.co' })));
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const id = both.find((r) => r.status === 201)!.body.data.id;
    expect(both.find((r) => r.status === 409)!.body).toMatchObject({ code: 'STUDIO_CLIENT_EXISTS', data: { clientId: id } });

    const contacts = [{ name: 'Mia', email: 'mia@cole.co' }, { name: 'Jo', email: 'jo@x.co', phone: '555' }, { name: 'Jo again', email: 'JO@x.co' }, { name: 'No mail' }, { name: '', email: 'z@x.co' }];
    expect((await call(m, 'post', '/clients/import', { contacts })).body.data).toEqual({ added: 1, skipped: 4 });
    expect((await call(m, 'post', '/clients/import', { contacts: Array.from({ length: 201 }, () => contacts[0]) })).status).toBe(400);

    await prisma.studioInvoice.create({ data: { creatorId: m.creatorId, clientId: id, status: 'SENT', sentAt: new Date(), number: '1' } });
    expect((await call(m, 'delete', `/clients/${id}`)).body.data.archived).toBe(true);
    expect((await made(m, '/clients', { name: 'Mia Cole', email: 'mia@cole.co' })).id).toBe(id);
    const jo = (await call(m, 'get', '/clients?q=jo')).body.data[0];
    await prisma.studioInvoice.create({ data: { creatorId: m.creatorId, clientId: jo.id } });
    expect((await call(m, 'delete', `/clients/${jo.id}`)).body.data.archived).toBe(false);
    expect(await prisma.studioClient.findUnique({ where: { id: jo.id } })).toBeNull();
  });
});

describe('settings and summary', () => {
  it('a first save starts in the zone of the weekly hours, not in New York', async () => {
    const before = await prisma.creatorProfile.findUniqueOrThrow({ where: { id: nora.creatorId }, select: { availability: true } });
    await prisma.studioProfile.deleteMany({ where: { creatorId: nora.creatorId } });
    await prisma.creatorProfile.update({ where: { id: nora.creatorId }, data: { availability: { timezone: 'Europe/Nicosia', weekly: {} } } });
    expect((await call(nora, 'get', '/settings')).body.data.timeZone).toBe('Europe/Nicosia');
    await call(nora, 'patch', '/settings', { welcomeSeen: true });
    expect((await prisma.studioProfile.findUniqueOrThrow({ where: { creatorId: nora.creatorId } })).timeZone).toBe('Europe/Nicosia');
    await prisma.studioProfile.deleteMany({ where: { creatorId: nora.creatorId } });
    await prisma.creatorProfile.update({ where: { id: nora.creatorId }, data: { availability: before.availability ?? undefined } });
  });

  it('the tax id is encrypted and only its last 4 come back', async () => {
    const r = await call(nora, 'patch', '/settings', { taxId: '12-3456789', businessName: 'Nora Lane Studio', timeZone: 'America/Los_Angeles', reminderDays: [7, 0, 7], welcomeSeen: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ taxIdLast4: '6789', businessName: 'Nora Lane Studio', reminderDays: [0, 7], storage: { limitBytes: 10 * 1024 ** 3 } });
    const row = await prisma.studioProfile.findUniqueOrThrow({ where: { creatorId: nora.creatorId } });
    expect(row.taxIdEnc).not.toContain('3456789');
    const all = JSON.stringify([r.body, (await call(nora, 'get', '/settings')).body, (await call(nora, 'get', '/summary')).body]);
    expect(all).not.toContain('3456789');
    expect(all).not.toContain(row.taxIdEnc);
    expect((await call(nora, 'get', '/access')).body.data.welcomeSeen).toBe(true);
    expect((await call(nora, 'patch', '/settings', { timeZone: 'Mars/Base' })).status).toBe(400);
    expect((await call(nora, 'patch', '/settings', { taxId: null })).body.data.taxIdLast4).toBeNull();
  });

  it('summary counts open and overdue invoices', async () => {
    const m = await maker('zoe', 'STUDIO');
    const c = await made(m, '/clients', { name: 'Finn', email: 'finn@x.co' });
    const inv = (d: object) => prisma.studioInvoice.create({ data: { creatorId: m.creatorId, clientId: c.id, status: 'SENT', sentAt: new Date(), totalCents: 10000, ...d } });
    await inv({ number: '1', dueDate: new Date('2026-01-05') });
    const part = await inv({ number: '2', status: 'PARTIAL', paidCents: 4000 });
    await prisma.studioPayment.create({ data: { invoiceId: part.id, kind: 'DEPOSIT', method: 'MANUAL', status: 'SUCCEEDED', amountCents: 4000, netCents: 4000, paidAt: new Date() } });
    const now = Date.now();
    await made(m, '/events', { title: 'Fitting', startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 60_000).toISOString() });
    const s = (await call(m, 'get', '/summary')).body.data;
    expect(s).toMatchObject({ monthCents: 4000, waitingCents: 16000, waitingCount: 2, pendingRequests: 0, setup: { businessName: false, payoutReady: false, hasClient: true, hasSentInvoice: true, dismissed: false } });
    expect(s.overdue).toEqual([expect.objectContaining({ number: '1', overdue: true, balanceCents: 10000, dueDate: '2026-01-05', clientName: 'Finn' })]);
    expect(s.today).toEqual([expect.objectContaining({ kind: 'EVENT', title: 'Fitting' })]);
  });
});

describe('calendar', () => {
  it('a plain day is the day of the creator; reminders go out once, in their time', async () => {
    const m = await maker('lou', 'STUDIO');
    await call(m, 'patch', '/settings', { timeZone: 'America/Los_Angeles' });
    // 06:30 UTC on the 11th is still the 10th in Los Angeles.
    const e = await made(m, '/events', { title: 'Late shoot', startsAt: '2030-03-11T06:30:00Z', endsAt: '2030-03-11T07:30:00Z', reminderMin: 60, place: 'Pier 9' });
    expect((await call(m, 'get', '/calendar?from=2030-03-10&to=2030-03-10')).body.data).toHaveLength(1);
    expect((await call(m, 'get', '/calendar?from=2030-03-12&to=2030-03-12')).body.data).toHaveLength(0);
    expect((await call(m, 'patch', `/events/${e.id}`, { endsAt: '2030-03-11T06:00:00Z' })).status).toBe(400);

    await prisma.subscription.updateMany({ where: { userId: m.id }, data: { periodEnd: null } });
    expect(await runStudioEventReminders(new Date('2030-03-11T05:29:00Z'))).toBe(0);
    const at = new Date('2030-03-11T05:31:00Z');
    expect((await Promise.all([runStudioEventReminders(at), runStudioEventReminders(at)])).reduce((a, b) => a + b)).toBe(1);
    const rows = await prisma.notification.findMany({ where: { userId: m.id, type: 'studio.event_reminder' } });
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({ eventId: e.id, body: expect.stringMatching(/Mar 10.*11:30.PM.*Pier 9/) });
    // Moved to a later time: reminded again.
    await call(m, 'patch', `/events/${e.id}`, { startsAt: '2030-03-12T06:30:00Z', endsAt: '2030-03-12T07:30:00Z' });
    expect(await runStudioEventReminders(new Date('2030-03-12T06:00:00Z'))).toBe(1);
  });
});

describe('files', () => {
  const ask = (u: TUser, extra: object = {}) => call(u, 'post', '/files/presign', { name: 'brief.pdf', mime: 'application/pdf', sizeBytes: 1000, ...extra });
  const keyOf = async (id: string) => (await prisma.studioFile.findUniqueOrThrow({ where: { id } })).storageKey;

  it('type and size limits', async () => {
    expect((await ask(nora, { mime: 'image/svg+xml' })).body.code).toBe('STUDIO_FILE_TYPE');
    expect((await ask(nora, { mime: 'constructor' })).body.code).toBe('STUDIO_FILE_TYPE');
    expect((await ask(nora, { sizeBytes: 50 * 1024 ** 2 + 1 })).body.code).toBe('STUDIO_FILE_SIZE');
    expect((await ask(nora, { mime: 'video/mp4', sizeBytes: 500 * 1024 ** 2 })).status).toBe(201);
    expect((await ask(nora, { mime: 'video/mp4', sizeBytes: 500 * 1024 ** 2 + 1 })).body.code).toBe('STUDIO_FILE_SIZE');
  });

  it('only a file that is what it says becomes visible; the key is private', async () => {
    const good = (await ask(nora, { name: '../offer.exe' })).body.data;
    const key = await keyOf(good.fileId);
    expect(key).toMatch(new RegExp(`^studio/${nora.creatorId}/[0-9a-f-]{36}\\.pdf$`));
    expect((await api().get(`${V1}/media/${key}`)).status).toBe(404);
    expect((await call(nora, 'post', `/files/${good.fileId}/complete`)).body.code).toBe('STUDIO_FILE_MISSING');
    expect((await call(nora, 'get', `/files/${good.fileId}/url`)).status).toBe(404);
    store.objects.set(key, { sizeBytes: 1000, start: PDF });
    const done = await call(nora, 'post', `/files/${good.fileId}/complete`);
    expect(done.body.data).toMatchObject({ id: good.fileId, name: '..-offer.exe.pdf' });
    expect(JSON.stringify(done.body)).not.toContain('studio/');
    expect((await call(nora, 'get', `/files/${good.fileId}/url`)).body.data).toMatchObject({ expiresIn: 300, url: expect.stringContaining('inline=true') });

    for (const real of [{ sizeBytes: 1000, start: Buffer.from('<html><script>') }, { sizeBytes: 999, start: PDF }]) {
      const bad = (await ask(nora)).body.data;
      const k = await keyOf(bad.fileId);
      store.objects.set(k, real);
      expect((await call(nora, 'post', `/files/${bad.fileId}/complete`)).body.code).toBe('STUDIO_FILE_REJECTED');
      expect(store.removed).toContain(k);
      expect((await call(nora, 'post', `/files/${bad.fileId}/complete`)).status).toBe(404);
    }
    expect((await call(nora, 'get', '/files')).body.data.map((f: { id: string }) => f.id)).toEqual([good.fileId]);
  });

  it('storage limit holds for uploads at the same time, and deleting makes room', async () => {
    const m = await maker('uma', 'STUDIO');
    const big = (n: number) => prisma.studioFile.create({ data: { creatorId: m.creatorId, name: `${n}.mp4`, mime: 'video/mp4', sizeBytes: 2_000_000_000, storageKey: `studio/${m.creatorId}/big-${n}`, status: 'READY' } });
    const files = await Promise.all([1, 2, 3, 4, 5].map(big));
    // About 737 MB is left: room for one of these, not for two.
    const size = 400 * 1024 ** 2;
    const two = await Promise.all([1, 2].map(() => ask(m, { mime: 'video/mp4', sizeBytes: size })));
    expect(two.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(two.find((r) => r.status === 409)!.body.code).toBe('STUDIO_STORAGE_FULL');
    expect((await call(m, 'delete', `/files/${files[0].id}`)).status).toBe(200);
    expect((await ask(m, { mime: 'video/mp4', sizeBytes: size })).status).toBe(201);
  });

  it('files of something already sent are locked', async () => {
    const c = await made(nora, '/clients', { name: 'Ola', email: 'ola@x.co' });
    const contract = await prisma.studioContract.create({ data: { creatorId: nora.creatorId, clientId: c.id, title: 'T', templateKey: 'OWN_PDF' } });
    const f = (await ask(nora, { contractId: contract.id })).body.data;
    store.objects.set(await keyOf(f.fileId), { sizeBytes: 1000, start: PDF });
    expect((await call(nora, 'post', `/files/${f.fileId}/complete`)).body.data).toMatchObject({ contractId: contract.id, clientId: c.id });
    await prisma.studioContract.update({ where: { id: contract.id }, data: { status: 'SENT', sentAt: new Date() } });
    expect((await call(nora, 'delete', `/files/${f.fileId}`)).body.code).toBe('STUDIO_FILE_LOCKED');
    expect((await ask(nora, { contractId: contract.id })).body.code).toBe('STUDIO_FILE_LOCKED');
  });

  it('clean-up removes old deleted files and unfinished uploads only', async () => {
    const m = await maker('vic', 'STUDIO');
    const old = (d: number) => new Date(Date.now() - d * DAY);
    const row = (tag: string, d: object) => prisma.studioFile.create({ data: { creatorId: m.creatorId, name: tag, mime: 'application/pdf', sizeBytes: 9, storageKey: `vic-${tag}`, status: 'READY', ...d } });
    await row('kept', {});
    await row('fresh-delete', { deletedAt: old(28.9) });
    await row('old-delete', { deletedAt: old(29) });
    await row('uploading', { status: 'UPLOADING' });
    await row('abandoned', { status: 'UPLOADING', createdAt: old(2) });
    await runStudioFileCleanup();
    expect(store.removed.filter((k) => k.startsWith('vic-')).sort()).toEqual(['vic-abandoned', 'vic-old-delete']);
    expect(await prisma.studioFile.count({ where: { creatorId: m.creatorId } })).toBe(3);
  });
});

describe('deleting the account', () => {
  it('keeps sent invoices, payments and signed contracts with their names, removes the rest', async () => {
    const m = await maker('wes', 'STUDIO');
    await call(m, 'patch', '/settings', { businessName: 'Wes Photo', taxId: '99-8887776' });
    const a = await made(m, '/clients', { name: 'Petra Quinn', email: 'petra@quinn.co', phone: '555-0142', notes: 'likes tea' });
    await made(m, '/clients', { name: 'Draft Only', email: 'draft@only.co' });
    await made(m, '/projects', { clientId: a.id, name: 'Petra wedding' });
    const sent = await prisma.studioInvoice.create({
      data: {
        creatorId: m.creatorId, clientId: a.id, status: 'PARTIAL', sentAt: new Date(), number: 'W-1', totalCents: 5000, paidCents: 2000, publicToken: randomUUID(), toSnapshot: { clientName: 'Petra Quinn', clientCompany: null, clientEmail: 'petra@quinn.co' },
        lines: { create: { description: 'Petra wedding', unitPriceCents: 5000 } },
        payments: { create: { kind: 'DEPOSIT', method: 'MANUAL', status: 'SUCCEEDED', amountCents: 2000, netCents: 2000, manualNote: 'cash from Petra', paidAt: new Date() } },
      },
    });
    await prisma.studioInvoice.create({ data: { creatorId: m.creatorId, clientId: a.id } });
    await prisma.studioContract.create({ data: { creatorId: m.creatorId, clientId: a.id, title: 'T', templateKey: 'RETAINER', status: 'SIGNED', signerName: 'Petra Quinn', publicToken: randomUUID() } });
    for (const status of ['DRAFT', 'SENT', 'DECLINED', 'EXPIRED', 'VOID'] as const) await prisma.studioContract.create({ data: { creatorId: m.creatorId, clientId: a.id, title: status, templateKey: 'RETAINER', status } });
    // Wes is also a client of Nora.
    await book(nora, m);
    await call(nora, 'get', '/clients');
    const leave = () => api().delete(`${V1}/users/me`).set(bearer(m)).send({ password: 'correct-horse-9' });
    expect((await leave()).status).toBe(409); // an open booking still blocks it
    await prisma.booking.updateMany({ where: { clientId: m.id }, data: { status: 'RELEASED' } });
    const r = await leave();
    expect(r.status, JSON.stringify(r.body)).toBe(200);

    const where = { creatorId: m.creatorId };
    const [invoices, clients] = await Promise.all([
      prisma.studioInvoice.findMany({ where, include: { lines: true, payments: true } }), prisma.studioClient.findMany({ where }),
    ]);
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({ id: sent.id, number: 'W-1', status: 'VOID', totalCents: 5000, publicToken: null });
    expect(invoices[0].toSnapshot).toEqual({ clientName: 'Petra Quinn', clientCompany: null });
    expect(invoices[0].lines[0].description).toBe('Petra wedding');
    expect(invoices[0].payments[0]).toMatchObject({ amountCents: 2000, manualNote: null });
    expect(clients).toEqual([expect.objectContaining({ name: 'Petra Quinn', email: null, phone: null, company: null, notes: '' })]);
    expect(JSON.stringify([invoices, clients])).not.toMatch(/quinn\.co|likes tea/i);
    expect(await prisma.studioProfile.count({ where })).toBe(0);
    expect(await prisma.studioContract.findMany({ where })).toEqual([expect.objectContaining({ status: 'SIGNED', signerName: 'Petra Quinn', publicToken: null })]);
    expect(await prisma.studioProject.count({ where })).toBe(0);
    expect(store.folders).toContain(m.creatorId);
    expect((await prisma.studioClient.findFirstOrThrow({ where: { creatorId: nora.creatorId, makoraUserId: m.id } })).name).toBe('Deleted user');
  });
});
