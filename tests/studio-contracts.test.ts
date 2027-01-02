import fontkit from '@pdf-lib/fontkit';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import jwt from 'jsonwebtoken';
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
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
import { contractPdf, deviceName, ownPdfSigned } from '../src/modules/Studio/studioContract.brandPdf';
import { pdfProblem, signedPdf, toPrintable } from '../src/modules/Studio/studioContract.pdf';
import { buildDocument, CONSENT_SHORT, CONSENT_TEXT, documentText, listTemplates, OLD_CONSENT_TEXT, TFieldValues } from '../src/modules/Studio/studioContract.templates';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [CLIENT, MAKORA, OTHER_CLIENT, FILE] = [ID(1), ID(2), ID(3), ID(4)];
const FIELDS = {
  services: 'a beach shoot', shootDate: '2027-02-01', location: 'Miami Beach', startTime: '1:00 PM', hours: 2, deliverables: '20 edited photos', format: 'JPG',
  deliveryDate: '2027-02-10', deliveryMethod: 'a Makora Studio download link', revisionRounds: 2, revisionDays: 5, feeCents: 45000, balanceDate: '2027-02-10',
  cancelHours: 48, licenceType: 'NON_EXCLUSIVE', purposes: 'Instagram and website', territory: 'the United States', term: '12 months', copyright: 'CREATOR',
  governingState: 'Florida',
};
const LICENCE_FIELDS = {
  content: '10 photos of the spring menu', licenceType: 'EXCLUSIVE', uses: 'websites, paid ads', territory: 'worldwide', term: '12 months', startDate: '2027-02-01',
  feeCents: 120050, feePeriod: 'PER_YEAR', renewalFee: 'to be agreed', paidAds: 'INCLUDED', creditRequired: 'NOT_REQUIRED', paymentGraceDays: 14, governingState: 'Texas',
};
const RETAINER_FIELDS = {
  monthlyWork: '8 short videos', monthlyFeeCents: 90000, invoiceDay: 1, dueDays: 7, startDate: '2027-02-01', unusedWork: 'ROLL_OVER', revisionRounds: 1,
  replyDays: 2, feedbackDays: 3, licenceType: 'EXCLUSIVE', purposes: 'social media', territory: 'Worldwide', term: '1 year', noticeDays: 30, pauseDays: 30,
  governingState: 'Ohio',
};
const SEND = { signerName: 'Anna B. Lee', agree: true };
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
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
const sent = async (extra: { templateKey?: string; [k: string]: unknown } = {}) => {
  const id = (await make(extra)).body.data.id as string;
  const res = await as('anna', 'post', `/contracts/${id}/send`, { ...SEND, ...(extra.templateKey === 'OWN_PDF' ? { ownsDocument: true } : {}) });
  expect(res.status).toBe(200);
  return { id, token: row(id).publicToken as string, hash: row(id).bodyHash as string };
};
const signBody = (hash: string) => ({ fullName: 'Lena Ortiz', agree: true, hash });
/** A contract as it was sent before the creator signed too. */
const oldSent = async (status: 'SENT' | 'SIGNED' = 'SENT', templateKey = 'CONTENT_SHOOT') => {
  const { id, token } = await sent();
  const bytes = templateKey === 'OWN_PDF' ? await plainPdf() : null;
  const bodyText = bytes ? '' : 'Beach shoot\n\n1. The shoot\nOld wording.';
  const hash = bytes ? createHash('sha256').update(bytes).digest('hex') : sha(bodyText);
  Object.assign(row(id), {
    templateKey, bodyText, bodyHash: hash, document: null, status, fields: { usage: 'Instagram', cancelDays: 3, feeCents: 45000, location: 'Miami' },
    audit: [{ kind: 'SENT', at: '2027-01-01T10:00:00.000Z', hash, clientEmail: 'lena@x.test', clientName: 'Lena Ortiz', creatorName: 'Anna Lee', businessName: 'Anna Studio' }],
  });
  if (bytes) h.store.set(`studio/c-anna/contracts/${id}/sent-${hash}.pdf`, bytes);
  return { id, token, hash, bodyText };
};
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
const sha256File = (key: string) => createHash('sha256').update(h.store.get(key) as Buffer).digest('hex');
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
    status: 'DRAFT', document: null, bodyText: '', bodyHash: null, publicToken: null, sentAt: null, viewedAt: null, expiresAt: null, decidedAt: null, signerName: null,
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
      expect((await as('bea', method, `/contracts/${id}${path}`, path === '/send' ? SEND : {})).status, method + path).toBe(404);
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
    const res = await as('anna', 'post', `/contracts/${id}/send`, SEND);
    expect([res.status, res.body.code]).toEqual([409, 'STUDIO_MAKORA_CLIENT']);
  });
});

describe('sending', () => {
  it('fixes the text and its hash, and refuses changes afterwards', async () => {
    const { id, token, hash } = await sent();
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(row(id).bodyText).toContain('The total fee is $450.');
    expect(row(id).bodyText).toContain('This is a general form, not legal advice.');
    expect(h.sendEmail.mock.calls[0][0]).toMatchObject({ to: 'lena@x.test', fromName: 'Anna Studio via Makora', replyTo: 'anna@x.test' });
    for (const r of [await as('anna', 'patch', `/contracts/${id}`, { title: 'Other' }), await as('anna', 'delete', `/contracts/${id}`), await as('anna', 'post', `/contracts/${id}/send`, SEND)]) {
      expect(r.body.code).toBe('STUDIO_CONTRACT_SENT');
    }
    expect(row(id)).toMatchObject({ title: 'Beach shoot', bodyHash: hash });
  });

  it('names missing fields and letters the PDF cannot show', async () => {
    const a = (await make({ fields: { location: 'Miami' } })).body.data;
    expect((await as('anna', 'post', `/contracts/${a.id}/send`, SEND)).body).toMatchObject({ code: 'STUDIO_CONTRACT_FIELDS' });
    const b = (await make({ fields: { ...FIELDS, services: 'Shoot 撮影' } })).body.data;
    expect((await as('anna', 'post', `/contracts/${b.id}/send`, SEND)).body).toMatchObject({ code: 'STUDIO_CONTRACT_TEXT' });
    expect((await make({ fields: { ...FIELDS, feeCents: -1 } })).status).toBe(400);
  });

  it('refuses a broken and a locked PDF, and accepts a good one', async () => {
    const { id } = (await make(ownPdf)).body.data;
    for (const bytes of [Buffer.from('%PDF-1.7 broken'), Buffer.from('hello'), await lockedPdf()]) {
      h.store.set('studio/c-anna/up.pdf', bytes);
      const res = await as('anna', 'post', `/contracts/${id}/send`, { ...SEND, ownsDocument: true });
      expect([res.status, res.body.code]).toEqual([400, 'STUDIO_CONTRACT_PDF']);
      expect(row(id).status).toBe('DRAFT');
    }
    expect(await pdfProblem(await lockedPdf())).toBe('ENCRYPTED');
    h.store.set('studio/c-anna/up.pdf', await plainPdf());
    expect((await as('anna', 'post', `/contracts/${id}/send`, { ...SEND, ownsDocument: true })).status).toBe(200);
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
    refused(await as('anna', 'post', `/contracts/${id}/send`, SEND));
    expect(row(id).status).toBe('DRAFT');
    expect(h.db.studioContract.rows).toHaveLength(1);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('reads well below, at and without the price', async () => {
    const text = async (fields: object) => (await make({ fields: { ...FIELDS, feeCents: 80_000, ...fields } })).body.data.previewText;
    expect(await text({ depositCents: 20_000 })).toContain('The total fee is $800. A deposit of 25% ($200) is due on signing. The balance is due by Feb 10, 2027. Payment is');
    expect(await text({ depositCents: 33_333 })).toContain('A deposit of $333.33 is due on signing.');
    expect(await text({ depositCents: 80_000 })).toContain('A deposit of 100% ($800) is due on signing. Payment is');
    expect(await text({ depositCents: 0 })).toContain('The total fee is $800. The balance is due by');
    // A draft without a price yet can be saved.
    expect((await make({ fields: { depositCents: 20_000 } })).status).toBe(201);
  });

  it('leaves the text of a sent contract as it was', async () => {
    const { id, token, hash, bodyText } = await oldSent();
    row(id).fields = TOO_HIGH;
    expect((await as('anna', 'get', `/contracts/${id}`)).body.data).toMatchObject({ previewText: bodyText, document: null });
    expect((await pub('get', token)).body.data).toMatchObject({ bodyText, hash, document: null });
  });
});

describe('the templates', () => {
  const P = { creatorName: 'Maya Torres', businessName: 'Maya Torres Photo', clientName: 'Jordan Lumen', clientCompany: null };
  const text = (key: string, v: TFieldValues) => documentText(buildDocument(key, v, P, 'MK-TEST-0001', '2027-01-07')!.document);

  it('number the clauses, keep references right and fill in the parties and the date', () => {
    const shoot = buildDocument('CONTENT_SHOOT', FIELDS, P, 'MK-TEST-0001', '2027-01-07')!.document;
    expect(shoot.clauses.map((x) => x.n)).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
    expect(shoot.clauses[0].runs).toEqual([
      { text: 'This agreement is made on ', fill: false }, { text: 'Jan 7, 2027', fill: true }, { text: ' between ', fill: false },
      { text: 'Maya Torres (Maya Torres Photo)', fill: true }, { text: ' ("Creator") and ', fill: false }, { text: 'Jordan Lumen', fill: true }, { text: ' ("Client").', fill: false },
    ]);
    const at = (key: string, v: TFieldValues, n: number) => buildDocument(key, v, P, 'x', '2027-01-07')!.document.clauses[n - 1].heading;
    expect(text('RETAINER', RETAINER_FIELDS)).toContain('until ended under clause 9.');
    expect(at('RETAINER', RETAINER_FIELDS, 9)).toBe('Ending the agreement');
    expect(text('USAGE_RIGHTS', LICENCE_FIELDS)).toContain('only if it is listed in clause 3.');
    expect(at('USAGE_RIGHTS', LICENCE_FIELDS, 3)).toBe('Licence');
  });

  it('leaves out a full stop before a comma', () => {
    expect(text('CONTENT_SHOOT', { ...FIELDS, services: 'Menu photos and the kitchen team.' })).toContain('the kitchen team, on ');
  });

  it('read well with optional fields filled and empty', () => {
    const { startTime: _a, hours: _b, format: _c, deliveryMethod: _d, ...bare } = FIELDS;
    const full = text('CONTENT_SHOOT', { ...FIELDS, hours: 1, lateFeePercent: 1.5, extraRevisionRate: '$60 per extra round', releases: 'Studio Inc.' });
    expect(full).toContain('2. Services. Creator will provide the following services: a beach shoot, on Feb 1, 2027 at Miami Beach starting at 1:00 PM for up to 1 hour.');
    expect(full).toContain('20 edited photos, in JPG, by Feb 10, 2027, through a Makora Studio download link.');
    expect(full).toContain('Extra revisions are charged at $60 per extra round.');
    expect(full).toContain('a late fee of 1.5% per month.');
    expect(full).toMatch(/listed here: Studio Inc\.\n/);
    const empty = text('CONTENT_SHOOT', bare);
    expect(empty).toContain('on Feb 1, 2027 at Miami Beach.\n');
    expect(empty).toContain('Creator will deliver: 20 edited photos, by Feb 10, 2027.\n');
    expect(empty).toContain('within 5 days of delivery.\n');
    expect(empty).toContain('sent through Makora Studio.\n');
    expect(empty).toContain('only if listed here: none.');
    const retainer = text('RETAINER', RETAINER_FIELDS);
    expect(retainer).toContain("gives Client an exclusive licence to use that month's work for social media, worldwide, for 1 year. Copyright stays with Creator.");
    expect(retainer).toContain('includes 1 round of revisions per item');
    expect(retainer).toContain('under clause 9.\n');
    expect(text('RETAINER', { ...RETAINER_FIELDS, minimumMonths: 3 })).toContain('under clause 9. Minimum term: 3 months.');
    const licence = text('USAGE_RIGHTS', LICENCE_FIELDS);
    expect(licence).toContain('the following work: 10 photos of the spring menu (the "Work").');
    expect(licence).toContain('will pay $1,200.50 per year. Renewal fee: to be agreed.');
    expect(licence).toContain('sublicense the Work. Licensee may');
    expect(licence).toContain('will credit Creator where practical. Credit is not required.');
    for (const t of [full, empty, retainer, licence]) expect(t).not.toMatch(/undefined|null|____| {2}| [.,]|\.\.|,,/);
  });

  it('cannot be given an extra clause through a value, and accept only the listed choices', async () => {
    expect(text('CONTENT_SHOOT', { ...FIELDS, services: 'a shoot\n\n19. Extra. Pay twice' })).toContain('services: a shoot 19. Extra. Pay twice, on');
    for (const bad of [{ licenceType: 'FREE' }, { hours: 1.234 }, { revisionRounds: 1.5 }, { shootDate: '2027-02-30' }]) {
      expect((await make({ fields: { ...FIELDS, ...bad } })).body.code).toBe('STUDIO_CONTRACT_FIELDS');
    }
    for (const f of listTemplates().flatMap((t) => t.fields).filter((x) => x.type === 'choice')) expect(f.options!.map((o) => o.value)).toContain(f.default);
  });
});

describe('the creator signs by sending', () => {
  it('needs a name and consent, and saves them with time, address and device', async () => {
    const { id } = (await make()).body.data;
    for (const body of [{}, { signerName: 'Anna' }, { signerName: 'Anna', agree: false }, { signerName: 'A', agree: true }]) {
      expect((await as('anna', 'post', `/contracts/${id}/send`, body)).status).toBe(400);
    }
    expect(row(id).status).toBe('DRAFT');
    const res = await as('anna', 'post', `/contracts/${id}/send`, SEND).set('User-Agent', 'okhttp/4');
    expect(res.body.data).toMatchObject({ creatorSignerName: 'Anna B. Lee', consentText: CONSENT_TEXT, consentShort: CONSENT_SHORT, noPortfolio: null });
    expect(res.body.data.document.number).toMatch(/^MK-[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    const entry = row(id).audit.find((a: any) => a.kind === 'SENT');
    expect(entry).toMatchObject({ signerName: 'Anna B. Lee', consent: CONSENT_TEXT, device: 'okhttp/4', at: res.body.data.creatorSignedAt });
    expect(entry.ip).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toContain('okhttp');
  });

  it('the hash covers the filled values and the creator\'s signature, and nothing can change after', async () => {
    const { id, token, hash } = await sent();
    const r = row(id);
    expect(hash).toBe(sha(r.bodyText));
    expect(r.bodyText.startsWith(documentText(r.document))).toBe(true);
    for (const part of ['Miami Beach', 'Signed by Creator: Anna B. Lee', r.audit[0].at, CONSENT_TEXT]) expect(r.bodyText).toContain(part);
    const before = structuredClone(r);
    const changes: ((x: any) => void)[] = [
      (x) => { x.document.clauses[5].runs[1].text = '$4,500'; },
      (x) => { x.audit[0].signerName = 'Someone Else'; },
      (x) => { x.bodyText += ' more'; },
      (x) => { x.document = null; },
    ];
    for (const change of changes) {
      change(r);
      expect((await pub('post', `${token}/sign`, signBody(hash))).body.code).toBe('STUDIO_CONTRACT_CHANGED');
      Object.assign(r, structuredClone(before));
    }
    expect((await pub('post', `${token}/sign`, signBody(hash))).status).toBe(200);
  });

  it('an own PDF needs the ownership tick, and its hash covers the file and the signature', async () => {
    h.store.set('studio/c-anna/up.pdf', await plainPdf());
    const { id } = (await make(ownPdf)).body.data;
    for (const body of [SEND, { ...SEND, ownsDocument: false }]) {
      const r = await as('anna', 'post', `/contracts/${id}/send`, body);
      expect([r.status, r.body.code]).toEqual([400, 'STUDIO_CONTRACT_OWNERSHIP']);
    }
    expect(row(id).status).toBe('DRAFT');
    const ok = await as('anna', 'post', `/contracts/${id}/send`, { ...SEND, ownsDocument: true });
    expect(ok.body.data).toMatchObject({ document: null, previewText: '', creatorSignerName: 'Anna B. Lee' });
    const [entry] = row(id).audit;
    expect(entry).toMatchObject({ ownsDocument: true, fileHash: sha256File('studio/c-anna/up.pdf') });
    expect(row(id).bodyText).toContain(entry.fileHash);
    expect(row(id).bodyHash).toBe(sha(row(id).bodyText));
    expect((await as('anna', 'get', `/contracts/${id}/pdf`)).body.data.url).toContain(`sent-${entry.fileHash}.pdf`);
  });
});

describe('the portfolio choice', () => {
  const signed = async (extra: object, choice: object) => {
    const c = await sent(extra);
    const open = (await pub('get', c.token)).body.data;
    const res = await pub('post', `${c.token}/sign`, { ...signBody(c.hash), ...choice });
    await vi.waitFor(() => expect(row(c.id).signedMailAt).toBeInstanceOf(Date));
    return { ...c, open, data: res.body.data, entry: row(c.id).audit.find((a: any) => a.kind === 'SIGNED') };
  };

  it('is saved with the signature and shown to both sides', async () => {
    const a = await signed({}, { noPortfolio: true });
    expect(a.open).toMatchObject({ asksPortfolio: true, noPortfolio: null });
    expect([a.data.noPortfolio, a.entry.noPortfolio]).toEqual([true, true]);
    expect((await as('anna', 'get', `/contracts/${a.id}`)).body.data.noPortfolio).toBe(true);
    const b = await signed({ templateKey: 'RETAINER', fields: RETAINER_FIELDS }, {});
    expect([b.data.noPortfolio, b.entry.noPortfolio]).toEqual([false, false]);
  });

  it('is ignored when the contract does not ask', async () => {
    const a = await signed({ templateKey: 'USAGE_RIGHTS', fields: LICENCE_FIELDS }, { noPortfolio: true });
    expect(a.open.asksPortfolio).toBe(false);
    expect(a.data.noPortfolio).toBeNull();
    expect(a.entry).not.toHaveProperty('noPortfolio');
  });
});

describe('contracts from before', () => {
  it('can still be read and signed with the text and consent they were sent with', async () => {
    for (const key of ['CONTENT_SHOOT', 'OWN_PDF']) {
      const { id, token, hash } = await oldSent('SENT', key);
      const open = (await pub('get', token)).body.data;
      expect(open).toMatchObject({ document: null, asksPortfolio: false, creatorSignerName: null, creatorSignedAt: null, consentText: OLD_CONSENT_TEXT });
      expect((await pub('post', `${token}/sign`, { ...signBody(hash), noPortfolio: true })).body.data).toMatchObject({ status: 'SIGNED', noPortfolio: null });
      await vi.waitFor(() => expect(row(id).signedMailAt).toBeInstanceOf(Date));
      const pdf = await PDFDocument.load(h.store.get(row(id).signedKey) as Buffer, { updateMetadata: false });
      expect(pdf.getPageCount()).toBe(2);
      // The plain PDF has the contract's own title, the branded one the template's.
      if (key !== 'OWN_PDF') expect(pdf.getTitle()).toBe('Beach shoot');
    }
  });

  it('a signed one keeps its stored PDF', async () => {
    const { id, token } = await oldSent('SIGNED');
    const bytes = await plainPdf();
    h.store.set('studio/c-anna/old-signed.pdf', bytes);
    Object.assign(row(id), { signedKey: 'studio/c-anna/old-signed.pdf', decidedAt: new Date(), signerName: 'Lena Ortiz' });
    const file = await pub('get', `${token}/pdf`).buffer(true).parse((res, done) => {
      const parts: Buffer[] = [];
      res.on('data', (d: Buffer) => parts.push(Buffer.from(d)));
      res.on('end', () => done(null, Buffer.concat(parts)));
    });
    expect(Buffer.compare(file.body, bytes)).toBe(0);
    expect((await as('anna', 'get', `/contracts/${id}/pdf`)).body.data.url).toContain('old-signed.pdf');
  });

  it('a copy keeps only what the new template knows, and sending asks for the rest', async () => {
    const { id } = await oldSent();
    const copy = (await as('anna', 'post', `/contracts/${id}/duplicate`)).body.data;
    expect(copy.fields).toEqual({ feeCents: 45000, location: 'Miami' });
    expect((await as('anna', 'post', `/contracts/${copy.id}/send`, SEND)).body.code).toBe('STUDIO_CONTRACT_FIELDS');
  });
});

it('the branded PDF holds very long values and names on Letter pages', async () => {
  const long = Object.fromEntries(listTemplates()[0].fields.map((f) => [f.key,
    f.type === 'long' ? 'word '.repeat(200) + 'x'.repeat(900) : f.type === 'text' ? 'W'.repeat(f.max) : f.default ?? (f.type === 'date' ? '2027-02-01' : 99)]));
  const P = { creatorName: 'W'.repeat(120), businessName: 'B'.repeat(120), clientName: 'Jordan', clientCompany: 'C'.repeat(120) };
  const d = buildDocument('CONTENT_SHOOT', long, P, 'MK-TEST-0001', '2027-01-07')!.document;
  const side = { name: 'W'.repeat(120), at: new Date().toISOString(), ip: 'f'.repeat(64), device: 'x'.repeat(400) };
  const pdf = await PDFDocument.load(await contractPdf(d, {
    ...P, number: d.number, timeZone: 'America/New_York', consent: CONSENT_TEXT, hash: 'f'.repeat(64), creator: side, client: { ...side, name: '山田太郎' }, noPortfolio: true, events: [],
  }));
  expect(pdf.getPageCount()).toBeGreaterThan(4);
  expect(pdf.getPages().every((p) => p.getWidth() === 612 && p.getHeight() === 792)).toBe(true);
  expect([deviceName('okhttp/4.9'), deviceName('Mozilla/5.0 (iPhone)'), deviceName('Mozilla/5.0 (Windows NT 10.0)')]).toEqual(['mobile app', 'mobile web', 'web']);
});

describe('a copy', () => {
  it('of an expired contract is a new draft that can be sent, and the old one stays', async () => {
    const a = await sent();
    row(a.id).expiresAt = new Date(Date.now() - 1000);
    const copy = await as('anna', 'post', `/contracts/${a.id}/duplicate`);
    expect(copy.status).toBe(201);
    expect(copy.body.data).toMatchObject({ status: 'DRAFT', title: 'Beach shoot', clientId: CLIENT, fields: FIELDS, signUrl: null, sentAt: null });
    expect(copy.body.data.id).not.toBe(a.id);
    expect((await as('anna', 'post', `/contracts/${copy.body.data.id}/send`, SEND)).status).toBe(200);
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

/** The fonts in a PDF and the text a reader would copy out of it, page by page. */
async function readPdf(bytes: Buffer) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const fonts = new Set<string>();
  const unpack = (x: unknown) => Buffer.from(decodePDFRawStream(x as PDFRawStream).decode()).toString('latin1');
  const pages = doc.getPages().map((page) => {
    const dict = page.node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict);
    const maps = new Map<string, Map<string, string>>();
    for (const [name, ref] of dict?.entries() ?? []) {
      const font = doc.context.lookup(ref, PDFDict);
      fonts.add(String(font.get(PDFName.of('BaseFont'))).slice(1));
      const cmap = font.lookup(PDFName.of('ToUnicode'));
      if (!cmap) continue;
      const map = new Map<string, string>();
      for (const [, from, to] of unpack(cmap).matchAll(/<([0-9A-F]{4})> <([0-9A-F]+)>/g)) {
        map.set(from, String.fromCharCode(...(to.match(/.{4}/g) as string[]).map((h) => parseInt(h, 16))));
      }
      maps.set(name.asString().slice(1), map);
    }
    const all = page.node.Contents() as PDFArray | undefined;
    const content = (all?.asArray() ?? []).map((ref) => unpack(doc.context.lookup(ref))).join('\n');
    let map: Map<string, string> | undefined;
    let text = '';
    for (const [, font, hex] of content.matchAll(/\/(\S+) [\d.]+ Tf|<([0-9A-F]*)> Tj/g)) {
      if (font) map = maps.get(font);
      else text += map ? (hex.match(/.{4}/g) ?? []).map((g) => map?.get(g) ?? '\ufffd').join('') : Buffer.from(hex, 'hex').toString('latin1');
      if (!font) text += '\n';
    }
    return text;
  });
  return { fonts: [...fonts], text: pages.join('\n'), pages: doc.getPageCount() };
}

/** Letters whose embedded shape differs from the font file: they would show wrong or not at all. */
async function brokenLetters(bytes: Buffer) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const dict = (x: unknown) => doc.context.lookup(x as never, PDFDict);
  const stream = (x: unknown) => Buffer.from(decodePDFRawStream(doc.context.lookup(x as never) as PDFRawStream).decode());
  const broken: string[] = [];
  let checked = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict) || String(object.get(PDFName.of('Subtype'))) !== '/Type0') continue;
    const name = /(Inter|Lora)-(Regular|Medium|Bold|Italic)/.exec(String(object.get(PDFName.of('BaseFont'))));
    if (!name) continue;
    const weight = { Regular: '400Regular', Medium: '500Medium', Bold: '700Bold', Italic: '400Regular_Italic' }[name[2] as 'Bold'];
    const source = fontkit.create(readFileSync(`assets/fonts/${name[1]}_${weight}.ttf`));
    const child = dict((object.lookup(PDFName.of('DescendantFonts'), PDFArray)).get(0));
    const embedded = fontkit.create(stream(dict(child.get(PDFName.of('FontDescriptor'))).get(PDFName.of('FontFile2'))));
    for (const [, id, code] of stream(object.get(PDFName.of('ToUnicode'))).toString('latin1').matchAll(/<([0-9A-F]{4})> <([0-9A-F]{4})>/g)) {
      const want = source.glyphForCodePoint(parseInt(code, 16)).path.toSVG();
      checked++;
      if (embedded.getGlyph(parseInt(id, 16)).path.toSVG() !== want) broken.push(`${name[0]} ${String.fromCharCode(parseInt(code, 16))}`);
    }
  }
  return { broken, checked };
}

const NAME = 'Zoë Núñez-Łęcka';
const accented = () => {
  const P = { creatorName: NAME, businessName: null, clientName: 'Renée O’Brien', clientCompany: 'Café “Señor” — 1:00' };
  const d = buildDocument('CONTENT_SHOOT', FIELDS, P, 'MK-TEST-0002', '2027-01-07')!.document;
  const side = { name: NAME, at: '2027-01-07T14:12:00.000Z', ip: '203.0.113.10', device: 'okhttp' };
  const r = { ...P, number: d.number, timeZone: 'America/New_York', consent: CONSENT_TEXT, hash: 'a'.repeat(64), creator: side, client: { ...side, name: 'Renée O’Brien' }, noPortfolio: false, events: [] };
  return { d, r };
};

describe('the fonts of the branded PDF', () => {
  it('embeds Lora and Inter, and accents, quotes and dashes stay selectable text', async () => {
    const { d, r } = accented();
    const bytes = await contractPdf(d, r);
    const { fonts, text } = await readPdf(bytes);
    for (const font of ['Inter-Regular', 'Inter-Medium', 'Inter-Bold', 'Lora-Regular', 'Lora-Italic']) expect(fonts.join()).toContain(font);
    expect(fonts.join()).not.toMatch(/Helvetica|Times/);
    for (const part of [NAME, 'Renée O’Brien', 'Café “Señor” — 1:00', '1:00 PM', 'Content Shoot Agreement']) expect(text).toContain(part);
    expect(text).not.toContain('\ufffd');
    const { broken, checked } = await brokenLetters(bytes);
    expect(checked).toBeGreaterThan(100);
    expect(broken).toEqual([]);
    // Only the letters used are embedded.
    expect(bytes.length).toBeLessThan(200_000);
  });

  it('puts them on the signature page of an own PDF too', async () => {
    const { r } = accented();
    const { fonts, text, pages } = await readPdf(await ownPdfSigned(await plainPdf(), 'Łódź shoot', r));
    expect(pages).toBe(2);
    expect(fonts.join()).toContain('Lora-Italic');
    expect(text).toContain('Łódź shoot');
    expect(text).toContain(NAME);
  });

  it('uses the built-in fonts when a file is missing, and still makes the PDF', async () => {
    vi.resetModules();
    vi.doMock('fs', async (orig) => {
      const fs = await orig<typeof import('fs')>();
      const readFileSync = (file: string, ...rest: []) => {
        if (String(file).endsWith('.ttf')) throw new Error('ENOENT');
        return fs.readFileSync(file, ...rest);
      };
      return { ...fs, readFileSync, default: { ...fs, readFileSync } };
    });
    try {
      const { contractPdf: plain } = await import('../src/modules/Studio/studioContract.brandPdf');
      const { d, r } = accented();
      const { fonts, text } = await readPdf(await plain(d, r));
      expect(fonts.join()).toContain('Helvetica');
      expect(fonts.join()).not.toContain('Inter');
      expect(text).toContain('Zoë Núñez-Lecka');
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });
});
