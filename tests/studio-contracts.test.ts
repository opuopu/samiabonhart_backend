import jwt from 'jsonwebtoken';
import { PDFDocument } from 'pdf-lib';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

// ADR-0026: Studio contracts with online signing.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, sendEmail: vi.fn(), notify: vi.fn(), store: new Map<string, Buffer>(), storeDown: false };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: h.notify }));
vi.mock('../src/lib/email', () => ({ sendEmail: h.sendEmail }));
vi.mock('../src/modules/Studio/studio.storage', async (orig) => ({
  ...(await orig<object>()),
  putStudioObject: async (key: string, bytes: Buffer) => {
    if (h.storeDown) throw new Error('storage down');
    h.store.set(key, bytes);
  },
  studioReadUrl: async (key: string) => ({ url: `https://files.test/${key}`, expiresIn: 300 }),
}));
vi.mock('../src/modules/Upload/upload.service', async (orig) => ({
  ...(await orig<object>()),
  readStoredObject: async (key: string) => (h.store.has(key) ? { bytes: h.store.get(key), contentType: 'application/pdf' } : null),
}));

import app from '../src/app';
import { runStudioContractExpiry, runStudioSignedCopies } from '../src/jobs/studioContractJobs';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { pdfProblem, signedPdf, toPrintable } from '../src/modules/Studio/studioContract.pdf';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [CLIENT, MAKORA, OTHER_CLIENT, FILE] = [ID(1), ID(2), ID(3), ID(4)];
const FIELDS = {
  shootDate: '2027-02-01', location: 'Miami Beach', deliverables: '20 edited photos', deliveryDate: '2027-02-10', feeCents: 45000, cancelDays: 3, usage: 'Instagram and website',
};
const row = (id: string) => h.db.studioContract.rows.find((r: any) => r.id === id);
const as = (user: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, body: object = {}) => {
  const r = request(app)[method](`/api/v1/studio${path}`).set('Authorization', `Bearer ${jwt.sign({ id: user }, 'test-secret')}`);
  return method === 'get' ? r : r.send(body);
};
// Each test gets its own address, so the rate limits do not mix.
let ip = 0;
const pub = (method: 'get' | 'post', path: string, body: object = {}) => {
  const r = request(app)[method](`/api/v1/public/studio/contract/${path}`).set('X-Forwarded-For', `1.1.1.1, 10.0.0.${ip}`).set('User-Agent', 'Phone');
  return method === 'get' ? r : r.send(body);
};
const make = (extra: object = {}) => as('anna', 'post', '/contracts', { title: 'Beach shoot', clientId: CLIENT, templateKey: 'CONTENT_SHOOT', fields: FIELDS, ...extra });
const sent = async (extra: object = {}) => {
  const id = (await make(extra)).body.data.id as string;
  const res = await as('anna', 'post', `/contracts/${id}/send`);
  expect(res.status).toBe(200);
  return { id, token: row(id).publicToken as string, hash: row(id).bodyHash as string };
};
const signBody = (hash: string) => ({ fullName: 'Lena Ortiz', agree: true, hash });
const plainPdf = async () => {
  const d = await PDFDocument.create();
  d.addPage();
  return Buffer.from(await d.save());
};
const lockedPdf = async () => {
  const d = await PDFDocument.create();
  d.addPage();
  d.context.trailerInfo.Encrypt = d.context.register(d.context.obj({ Filter: 'Standard', V: 1, R: 2 }));
  return Buffer.from(await d.save({ useObjectStreams: false }));
};
const ownPdf = { templateKey: 'OWN_PDF', fields: undefined, fileId: FILE };

beforeEach(async () => {
  ip++;
  vi.clearAllMocks();
  h.sendEmail.mockResolvedValue(true);
  h.notify.mockResolvedValue(null);
  h.store.clear();
  h.storeDown = false;
  const db: any = makeDb();
  h.db = db;
  for (const t of ['subscription', 'studioProfile', 'studioClient', 'studioProject', 'studioFile', 'adminUser']) db[t] = table(t);
  const contracts: any = table('studioContract', () => ({
    status: 'DRAFT', bodyText: '', bodyHash: null, publicToken: null, sentAt: null, viewedAt: null, expiresAt: null, decidedAt: null, signerName: null,
    signedKey: null, signedMailAt: null, consentText: null, audit: [], updatedAt: new Date(1000),
  }));
  const join = (c: any) => c && ({
    ...c,
    client: { ...db.studioClient.rows.find((x: any) => x.id === c.clientId) },
    creator: { id: c.creatorId, userId: 'anna', displayName: 'Anna Lee', studio: { businessName: 'Anna Studio', timeZone: 'America/New_York' }, user: { ...db.user.rows.find((u: any) => u.id === 'anna') } },
  });
  for (const fn of ['findUnique', 'findFirst']) {
    const real = contracts[fn];
    contracts[fn] = async (q: any) => join(await real(q));
  }
  const many = contracts.findMany;
  contracts.findMany = async (q: any) => (await many(q)).map(join);
  db.studioContract = contracts;
  db.$transaction = async (fn: any) => fn(db);
  db.$queryRaw = vi.fn(async () => []);
  for (const [user, tier] of [['anna', 'STUDIO'], ['bea', 'STUDIO'], ['plusonly', 'PLUS'], ['free', null]] as const) {
    await db.user.create({ data: { id: user, email: `${user}@x.test`, role: 'CREATOR', deletedAt: null, suspendedAt: null } });
    await db.creatorProfile.create({ data: { id: `c-${user}`, userId: user, displayName: user } });
    if (tier) await db.subscription.create({ data: { userId: user, tier, status: 'ACTIVE', periodEnd: null } });
  }
  const client = { creatorId: 'c-anna', company: null, source: 'OWN', makoraUserId: null, archivedAt: null };
  await db.studioClient.create({ data: { ...client, id: CLIENT, name: 'Lena Ortiz', email: 'lena@x.test' } });
  await db.studioClient.create({ data: { ...client, id: MAKORA, name: 'Mia', email: null, source: 'MAKORA', makoraUserId: 'mia' } });
  await db.studioClient.create({ data: { ...client, id: OTHER_CLIENT, creatorId: 'c-bea', name: 'Omar', email: 'omar@x.test' } });
  await db.studioFile.create({ data: { id: FILE, creatorId: 'c-anna', mime: 'application/pdf', status: 'READY', sizeBytes: 900, storageKey: 'studio/c-anna/up.pdf', deletedAt: null } });
  await db.businessRule.create({ data: { key: 'STUDIO_ENABLED', value: true } });
  clearBusinessRuleCache();
});

describe('who may use contracts', () => {
  it('blocks Free and Plus', async () => {
    for (const user of ['free', 'plusonly']) {
      expect((await as(user, 'post', '/contracts', { title: 'x', clientId: CLIENT, templateKey: 'RETAINER' })).body.code).toBe('STUDIO_REQUIRED');
      expect((await as(user, 'get', '/contracts')).status).toBe(403);
    }
  });

  it('never reaches another creator', async () => {
    const { id } = await sent();
    for (const [method, path] of [['get', ''], ['patch', ''], ['delete', ''], ['post', '/send'], ['post', '/resend'], ['post', '/void'], ['get', '/pdf']] as const) {
      expect((await as('bea', method, `/contracts/${id}${path}`)).status, method + path).toBe(404);
    }
    expect((await as('bea', 'get', '/contracts')).body.data).toEqual([]);
    expect((await make({ clientId: OTHER_CLIENT })).status).toBe(404);
    expect((await as('bea', 'post', '/contracts', { title: 'x', clientId: OTHER_CLIENT, ...ownPdf })).status).toBe(404);
    expect(row(id).status).toBe('SENT');
  });

  it('refuses a Makora client, also one that became one after the draft', async () => {
    expect((await make({ clientId: MAKORA })).body.code).toBe('STUDIO_MAKORA_CLIENT');
    const { id } = (await make()).body.data;
    h.db.studioClient.rows[0].makoraUserId = 'lena';
    const res = await as('anna', 'post', `/contracts/${id}/send`);
    expect([res.status, res.body.code]).toEqual([409, 'STUDIO_MAKORA_CLIENT']);
  });
});

describe('sending', () => {
  it('fixes the text and its hash, and refuses changes afterwards', async () => {
    const { id, token, hash } = await sent();
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(row(id).bodyText).toContain('$450.00');
    expect(row(id).bodyText).toContain('General form, not legal advice');
    expect(h.sendEmail.mock.calls[0][0]).toMatchObject({ to: 'lena@x.test', fromName: 'Anna Studio via Makora', replyTo: 'anna@x.test' });
    for (const r of [await as('anna', 'patch', `/contracts/${id}`, { title: 'Other' }), await as('anna', 'delete', `/contracts/${id}`), await as('anna', 'post', `/contracts/${id}/send`)]) {
      expect(r.body.code).toBe('STUDIO_CONTRACT_SENT');
    }
    expect(row(id)).toMatchObject({ title: 'Beach shoot', bodyHash: hash });
  });

  it('names missing fields and letters the PDF cannot show', async () => {
    const a = (await make({ fields: { location: 'Miami' } })).body.data;
    expect((await as('anna', 'post', `/contracts/${a.id}/send`)).body).toMatchObject({ code: 'STUDIO_CONTRACT_FIELDS' });
    const b = (await make({ title: 'Shoot 撮影' })).body.data;
    expect((await as('anna', 'post', `/contracts/${b.id}/send`)).body).toMatchObject({ code: 'STUDIO_CONTRACT_TEXT' });
    expect((await make({ fields: { ...FIELDS, feeCents: -1 } })).status).toBe(400);
  });

  it('refuses a broken and a locked PDF, and accepts a good one', async () => {
    const { id } = (await make(ownPdf)).body.data;
    for (const bytes of [Buffer.from('%PDF-1.7 broken'), Buffer.from('hello'), await lockedPdf()]) {
      h.store.set('studio/c-anna/up.pdf', bytes);
      const res = await as('anna', 'post', `/contracts/${id}/send`);
      expect([res.status, res.body.code]).toEqual([400, 'STUDIO_CONTRACT_PDF']);
      expect(row(id).status).toBe('DRAFT');
    }
    expect(await pdfProblem(await lockedPdf())).toBe('ENCRYPTED');
    h.store.set('studio/c-anna/up.pdf', await plainPdf());
    expect((await as('anna', 'post', `/contracts/${id}/send`)).status).toBe(200);
  });
});

describe('the deposit', () => {
  const TOO_HIGH = { ...FIELDS, feeCents: 80_000, depositCents: 90_000 };
  const refused = (r: { status: number; body: any }) => {
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'STUDIO_CONTRACT_DEPOSIT', data: { fields: ['Deposit'], keys: ['depositCents'] } });
  };

  it('cannot be higher than the price: create, edit, copy and send', async () => {
    refused(await make({ fields: TOO_HIGH }));
    expect(h.db.studioContract.rows).toHaveLength(0);
    const { id } = (await make()).body.data;
    refused(await as('anna', 'patch', `/contracts/${id}`, { fields: TOO_HIGH }));
    expect(row(id).fields).toEqual(FIELDS);
    // Saved before this rule.
    row(id).fields = TOO_HIGH;
    refused(await as('anna', 'post', `/contracts/${id}/duplicate`));
    refused(await as('anna', 'post', `/contracts/${id}/send`));
    expect(row(id).status).toBe('DRAFT');
    expect(h.db.studioContract.rows).toHaveLength(1);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('reads well below, at and without the price', async () => {
    const text = async (fields: object) => (await make({ fields: { ...FIELDS, feeCents: 80_000, ...fields } })).body.data.previewText;
    expect(await text({ depositCents: 20_000 })).toContain('will pay $800.00. Of this, $200.00 is a deposit, due before the shoot.');
    const full = await text({ depositCents: 80_000 });
    expect(full).toContain('will pay $800.00. The full amount is a deposit, due before the shoot.');
    expect(full).not.toContain('Of this');
    expect(await text({ depositCents: 0 })).not.toContain('is a deposit');
    // A draft without a price yet can be saved.
    expect((await make({ fields: { depositCents: 20_000 } })).status).toBe(201);
  });

  it('leaves the text of a sent contract as it was', async () => {
    const { id, token, hash } = await sent();
    Object.assign(row(id), { fields: TOO_HIGH, bodyText: 'Old text, 7 day(s)' });
    expect((await as('anna', 'get', `/contracts/${id}`)).body.data.previewText).toBe('Old text, 7 day(s)');
    expect((await pub('get', token)).body.data).toMatchObject({ bodyText: 'Old text, 7 day(s)', hash });
  });

  it('uses the right singular and plural', async () => {
    const days = async (cancelDays?: number) => (await make({ fields: { ...FIELDS, cancelDays } })).body.data.previewText;
    expect(await days(1)).toContain('at least 1 day before');
    expect(await days(7)).toContain('at least 7 days before');
    expect(await days(undefined)).toContain('at least ________ days before');
    const retainer = (await make({ templateKey: 'RETAINER', fields: { months: 1, noticeDays: 14 } })).body.data.previewText;
    expect(retainer).toContain('goes on for 1 month.');
    expect(retainer).toContain('the other 14 days before.');
  });
});

describe('a copy', () => {
  it('of an expired contract is a new draft that can be sent, and the old one stays', async () => {
    const a = await sent();
    row(a.id).expiresAt = new Date(Date.now() - 1000);
    const copy = await as('anna', 'post', `/contracts/${a.id}/duplicate`);
    expect(copy.status).toBe(201);
    expect(copy.body.data).toMatchObject({ status: 'DRAFT', title: 'Beach shoot', clientId: CLIENT, fields: FIELDS, signUrl: null, sentAt: null });
    expect(copy.body.data.id).not.toBe(a.id);
    expect((await as('anna', 'post', `/contracts/${copy.body.data.id}/send`)).status).toBe(200);
    expect(row(a.id).publicToken).toBe(a.token);
    expect((await as('bea', 'post', `/contracts/${a.id}/duplicate`)).status).toBe(404);
    expect((await as('free', 'post', `/contracts/${a.id}/duplicate`)).status).toBe(403);
  });

  it('keeps the own PDF, or asks for a new one when it was deleted', async () => {
    const id = (await make(ownPdf)).body.data.id;
    expect((await as('anna', 'post', `/contracts/${id}/duplicate`)).body.data.fileId).toBe(FILE);
    h.db.studioFile.rows[0].deletedAt = new Date();
    expect((await as('anna', 'post', `/contracts/${id}/duplicate`)).body.data.fileId).toBeNull();
  });
});

describe('signing', () => {
  it('shows the contract without internal ids and is not stored or indexed', async () => {
    const { id, token, hash } = await sent();
    const res = await pub('get', token);
    expect(res.body.data).toMatchObject({ status: 'SENT', hash, creatorName: 'Anna Lee', businessName: 'Anna Studio', timeZone: 'America/New_York', clientName: 'Lena Ortiz', pdfUrl: null });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toContain('noindex');
    const text = JSON.stringify(res.body);
    for (const secret of [id, CLIENT, 'c-anna', 'x.test']) expect(text).not.toContain(secret);
    expect(row(id).viewedAt).toBeInstanceOf(Date);
    expect((await pub('get', 'a'.repeat(43))).status).toBe(404);
  });

  it('works once when two people press at the same moment, and mails both sides once', async () => {
    const { id, token, hash } = await sent();
    h.sendEmail.mockClear();
    const res = await Promise.all([pub('post', `${token}/sign`, signBody(hash)), pub('post', `${token}/sign`, signBody(hash))]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(row(id)).toMatchObject({ status: 'SIGNED', signerName: 'Lena Ortiz', signerIp: `10.0.0.${ip}`, signerAgent: 'Phone' });
    expect(row(id).consentText).toBeTruthy();
    expect(row(id).audit.filter((a: any) => a.kind === 'SIGNED')).toHaveLength(1);
    await vi.waitFor(() => expect(row(id).signedMailAt).toBeInstanceOf(Date));
    expect(h.sendEmail.mock.calls.map((c) => c[0].to).sort()).toEqual(['anna@x.test', 'lena@x.test']);
    expect(row(id).signedKey.startsWith('studio/c-anna/')).toBe(true);
    const pdf = await PDFDocument.load(h.store.get(row(id).signedKey) as Buffer);
    expect(pdf.getPageCount()).toBeGreaterThanOrEqual(2);
  });

  it('refuses another hash, and signing without agreeing', async () => {
    const { id, token, hash } = await sent();
    expect((await pub('post', `${token}/sign`, signBody('0'.repeat(64)))).body.code).toBe('STUDIO_CONTRACT_CHANGED');
    expect((await pub('post', `${token}/sign`, { ...signBody(hash), agree: false })).status).toBe(400);
    expect(row(id).status).toBe('SENT');
  });

  it('shows void, expired and declined, but does not sign them', async () => {
    const a = await sent();
    await as('anna', 'post', `/contracts/${a.id}/void`);
    const b = await sent();
    row(b.id).expiresAt = new Date(Date.now() - 1000);
    const c = await sent();
    expect((await pub('post', `${c.token}/decline`)).body.data.status).toBe('DECLINED');
    for (const [x, status] of [[a, 'VOID'], [b, 'EXPIRED'], [c, 'DECLINED']] as const) {
      expect((await pub('get', x.token)).body.data).toMatchObject({ status, bodyText: null, hash: null });
      expect((await pub('post', `${x.token}/sign`, signBody(x.hash))).body.code).toBe(`STUDIO_CONTRACT_${status}`);
    }
    expect(await runStudioContractExpiry()).toBe(1);
    expect(row(b.id).status).toBe('EXPIRED');
  });

  it('still works after the plan ended and with Studio switched off', async () => {
    const { token, hash } = await sent();
    h.db.subscription.rows.length = 0;
    h.db.businessRule.rows[0].value = false;
    clearBusinessRuleCache();
    expect((await as('anna', 'get', '/contracts')).status).not.toBe(200);
    expect((await pub('post', `${token}/sign`, signBody(hash))).status).toBe(200);
  });

  it('a suspended creator: can be read but not signed; a deleted one: gone', async () => {
    const { token, hash } = await sent();
    const anna = h.db.user.rows.find((u: any) => u.id === 'anna');
    expect((await pub('get', token)).body.data.canSign).toBe(true);
    anna.suspendedAt = new Date();
    expect((await pub('get', token)).body.data).toMatchObject({ status: 'SENT', canSign: false });
    const r = await pub('post', `${token}/sign`, signBody(hash));
    expect([r.status, r.body.code]).toEqual([409, 'STUDIO_CREATOR_PAUSED']);
    Object.assign(anna, { suspendedAt: null, deletedAt: new Date() });
    expect((await pub('get', token)).status).toBe(404);
    expect((await pub('post', `${token}/sign`, signBody(hash))).status).toBe(404);
  });

  it('keeps the signature when the PDF or an email fails, and the job finishes it without mailing twice', async () => {
    const { id, token, hash } = await sent();
    h.sendEmail.mockClear();
    h.storeDown = true;
    expect((await pub('post', `${token}/sign`, signBody(hash))).status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(row(id)).toMatchObject({ status: 'SIGNED', signedKey: null, signedMailAt: null });
    h.storeDown = false;
    h.sendEmail.mockImplementation(async (m: any) => {
      if (m.to === 'anna@x.test') throw new Error('mail down');
      return true;
    });
    expect(await runStudioSignedCopies()).toBe(0);
    h.sendEmail.mockResolvedValue(true);
    expect(await runStudioSignedCopies(new Date(Date.now() + 3_600_000))).toBe(1);
    expect(h.sendEmail.mock.calls.filter((c) => c[0].to === 'lena@x.test')).toHaveLength(1);
    expect(row(id)).toMatchObject({ status: 'SIGNED', signedMailAt: expect.any(Date) });
  });

  it('signs the PDF that was sent, also when the upload changed later', async () => {
    h.store.set('studio/c-anna/up.pdf', await plainPdf());
    const { id, token, hash } = await sent(ownPdf);
    h.store.set('studio/c-anna/up.pdf', Buffer.from('other'));
    const open = (await pub('get', token)).body.data;
    expect(open.pdfUrl).toContain(`/public/studio/contract/${token}/pdf`);
    expect(open.bodyText).toBeNull();
    const file = await pub('get', `${token}/pdf`);
    expect([file.status, file.headers['content-type']]).toEqual([200, 'application/pdf']);
    await pub('post', `${token}/sign`, signBody(hash));
    await vi.waitFor(() => expect(row(id).signedMailAt).toBeInstanceOf(Date));
    expect((await PDFDocument.load(h.store.get(row(id).signedKey) as Buffer)).getPageCount()).toBe(2);
  });

  it('limits tries per address', async () => {
    const { token } = await sent();
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await pub('post', `${token}/sign`, signBody('0'.repeat(64)))).status);
    expect(codes[19]).toBe(409);
    expect(codes[20]).toBe(429);
  });
});

it('prints names from other alphabets without crashing', async () => {
  expect(toPrintable('Łukasz Dvořák é').text).toBe('Lukasz Dvorák é');
  const r = { title: '撮影', creatorName: 'A', clientName: 'B', signerName: '山田太郎', signedAt: new Date().toISOString(), ip: '::1', device: 'x'.repeat(400), consent: 'ok', sha256: 'f'.repeat(64), events: [] };
  expect((await signedPdf({ text: `Title\n${'word '.repeat(3000)}` }, r)).length).toBeGreaterThan(1000);
});
