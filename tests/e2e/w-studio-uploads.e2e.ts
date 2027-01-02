import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runStudioFileCleanup, runStudioFileScan } from '../../src/jobs/studioJobs';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { removeCreatorFolder } from '../../src/modules/Studio/studio.files.storage';
import { fakeClamd } from '../helpers/fakeClamd';
import { api, bearer, HOUR, prisma, signUp, TUser, uniqueEmail, V1 } from './helpers';

// Virus scan and uploads in parts. The scanner is a fake clamd over real TCP, storage is kept in memory.

type TMaker = TUser & { creatorId: string };
type TInput = { Key: string; UploadId: string; Prefix: string; Range?: string; Delete: { Objects: { Key: string }[] }; MultipartUpload: { Parts: { PartNumber: number; ETag: string }[] } };
const MB = 1024 * 1024;
const PART = 8 * MB;
const objects = new Map<string, Buffer>();
const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
const storage = { down: false, joined: [] as number[][] };
const gone = (name: string) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: 404 } });

async function send(command: { constructor: { name: string }; input: TInput }) {
  const { input } = command;
  if (storage.down) throw new Error('storage is down');
  const upload = () => uploads.get(input.UploadId) ?? (() => { throw gone('NoSuchUpload'); })();
  switch (command.constructor.name) {
    case 'HeadObjectCommand': if (!objects.has(input.Key)) throw gone('NotFound'); return { ContentLength: objects.get(input.Key)!.length };
    case 'GetObjectCommand': {
      const all = objects.get(input.Key);
      if (!all) throw gone('NoSuchKey');
      const body = Readable.from([input.Range ? all.subarray(0, 64) : all]);
      return { Body: Object.assign(body, { transformToByteArray: async () => all.subarray(0, 64) }) };
    }
    case 'DeleteObjectsCommand': input.Delete.Objects.forEach((o) => objects.delete(o.Key)); return {};
    case 'ListObjectsV2Command': return { Contents: [...objects.keys()].filter((k) => k.startsWith(input.Prefix)).map((Key) => ({ Key })) };
    case 'CreateMultipartUploadCommand': { const UploadId = randomUUID(); uploads.set(UploadId, { key: input.Key, parts: new Map() }); return { UploadId }; }
    // Given back in the order they came in: our code has to sort them.
    case 'ListPartsCommand': return { Parts: [...upload().parts].map(([PartNumber, b]) => ({ PartNumber, Size: b.length, ETag: `"${PartNumber}-${b.length}"` })) };
    case 'CompleteMultipartUploadCommand': {
      const numbers = input.MultipartUpload.Parts.map((p) => p.PartNumber);
      storage.joined.push(numbers);
      objects.set(input.Key, Buffer.concat(numbers.map((n) => upload().parts.get(n)!)));
      uploads.delete(input.UploadId);
      return {};
    }
    case 'AbortMultipartUploadCommand': upload(); uploads.delete(input.UploadId); return {};
    case 'ListMultipartUploadsCommand': return { Uploads: [...uploads].filter(([, u]) => u.key.startsWith(input.Prefix)).map(([UploadId, u]) => ({ UploadId, Key: u.key })) };
    default: throw new Error(command.constructor.name);
  }
}

const pdf = (size = 1000) => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(size - 9, 65)]);
const call = (u: TUser, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => {
  const r = api()[method](`${V1}/studio${path}`).set(bearer(u));
  return body ? r.send(body) : r;
};
async function maker(name: string): Promise<TMaker> {
  const u = await signUp(name);
  await prisma.user.update({ where: { id: u.id }, data: { role: 'CREATOR' } });
  const c = await prisma.creatorProfile.create({ data: { userId: u.id, displayName: name } });
  await prisma.subscription.create({ data: { userId: u.id, tier: 'STUDIO', product: 'makora_studio_monthly', period: 'MONTHLY', status: 'ACTIVE', store: 'APPLE', periodEnd: new Date(Date.now() + 30 * 24 * HOUR) } });
  return { ...u, creatorId: c.id };
}
const rowOf = (id: string) => prisma.studioFile.findUniqueOrThrow({ where: { id } });
const ask = async (extra: object = {}) => {
  const r = await call(lena, 'post', '/files/presign', { name: 'Brief Hartley.pdf', mime: 'application/pdf', sizeBytes: 1000, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const id = r.body.data.fileId as string;
  return { id, key: (await rowOf(id)).storageKey };
};
/** A single upload whose file is in storage. */
const put = async (extra: object = {}) => {
  const f = await ask(extra);
  objects.set(f.key, pdf());
  return f;
};
const complete = (id: string, u: TUser = lena) => call(u, 'post', `/files/${id}/complete`);
const dueNow = (id: string) => prisma.studioFile.update({ where: { id }, data: { scanNextAt: null } });

let lena: TMaker;
let otto: TMaker;
let clamd: Awaited<ReturnType<typeof fakeClamd>>;
const scannerOn = () => Object.assign(process.env, { CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: String(clamd.port) });

beforeAll(async () => {
  Object.assign(process.env, { S3_BUCKET: 'e2e-bucket', S3_ENDPOINT: 'https://s3.test', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 's' });
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(send as never);
  clamd = await fakeClamd();
  await prisma.businessRule.update({ where: { key: 'STUDIO_ENABLED' }, data: { value: true } });
  clearBusinessRuleCache();
  lena = await maker('lena');
  otto = await maker('otto');
});
afterAll(async () => {
  await clamd.stop();
  for (const k of ['CLAMAV_HOST', 'CLAMAV_PORT', 'S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) delete process.env[k];
});
beforeEach(() => {
  scannerOn();
  Object.assign(clamd.state, { mode: 'clean', limit: Infinity, delayMs: 0 });
  storage.down = false;
});

describe('virus scan', () => {
  it('clean: ready at once, the scanner saw the whole file', async () => {
    const f = await put();
    const r = await complete(f.id);
    expect(r.body.data).toMatchObject({ id: f.id, status: 'READY' });
    expect(clamd.state.files.at(-1)!.equals(pdf())).toBe(true);
    expect((await rowOf(f.id)).scannedAt).not.toBeNull();
    expect((await call(lena, 'get', `/files/${f.id}/url`)).status).toBe(200);
  });

  it('infected: refused, out of storage, the creator is told, a second try is 404', async () => {
    const f = await put();
    clamd.state.mode = 'infected';
    const r = await complete(f.id);
    expect([r.status, r.body.code]).toEqual([400, 'STUDIO_FILE_INFECTED']);
    expect(objects.has(f.key)).toBe(false);
    expect((await complete(f.id)).status).toBe(404);
    expect((await call(lena, 'get', `/files/${f.id}/url`)).status).toBe(404);
    expect((await call(lena, 'get', `/files/${f.id}`)).body.data.status).toBe('REJECTED');
    const told = await prisma.notification.findMany({ where: { userId: lena.id, type: 'studio.file_infected' } });
    expect(told).toHaveLength(1);
    expect(JSON.stringify(told)).not.toContain('Eicar');
  });

  it('scanner down: the file waits, cannot be used anywhere, and the job goes on later', async () => {
    const client = await prisma.studioClient.create({ data: { creatorId: lena.creatorId, name: 'Mara Hartley', email: uniqueEmail('mara') } });
    await prisma.creatorProfile.update({ where: { id: lena.creatorId }, data: { payoutReady: true, payoutAccountRef: 'acct_lena' } });
    const invoice = await prisma.studioInvoice.create({ data: { creatorId: lena.creatorId, clientId: client.id, totalCents: 5000, lines: { create: { description: 'Photo day', unitPriceCents: 5000 } } } as never });
    const f = await put({ invoiceId: invoice.id });
    process.env.CLAMAV_PORT = '1';
    const r = await complete(f.id);
    expect([r.status, r.body.data.status]).toEqual([200, 'SCANNING']);
    expect((await rowOf(f.id)).scanNextAt!.getTime()).toBeGreaterThan(Date.now());

    expect((await call(lena, 'get', `/files/${f.id}/url`)).body.code).toBe('STUDIO_FILE_SCANNING');
    expect((await call(lena, 'patch', '/settings', { logoFileId: f.id })).body.code).toBe('STUDIO_FILE_SCANNING');
    expect((await call(lena, 'post', '/contracts', { clientId: client.id, title: 'Shoot', templateKey: 'OWN_PDF', fileId: f.id })).body.code).toBe('STUDIO_FILE_SCANNING');
    expect((await call(lena, 'post', `/invoices/${invoice.id}/send`)).body.code).toBe('STUDIO_FILE_SCANNING');
    expect((await call(lena, 'get', `/invoices/${invoice.id}`)).body.data.files).toEqual([]);
    const ids = async (q: string) => (await call(lena, 'get', `/files${q}`)).body.data.map((x: { id: string }) => x.id);
    expect(await ids('')).not.toContain(f.id);
    expect(await ids('?scanning=true')).toContain(f.id);

    await dueNow(f.id);
    expect(await runStudioFileScan()).toBe(0);
    expect((await rowOf(f.id)).status).toBe('SCANNING');
    scannerOn();
    expect(await runStudioFileScan()).toBe(1);
    expect(await rowOf(f.id)).toMatchObject({ status: 'READY', invoiceId: invoice.id });
  });

  it('over the size limit, or a cut file: waits, never ready', async () => {
    const f = await put();
    clamd.state.limit = 500;
    expect((await complete(f.id)).body.data.status).toBe('SCANNING');
    clamd.state.limit = Infinity;
    clamd.state.mode = 'skipped';
    await dueNow(f.id);
    expect(await runStudioFileScan()).toBe(0);
    clamd.state.mode = 'clean';
    objects.set(f.key, pdf(900));
    await dueNow(f.id);
    expect(await runStudioFileScan()).toBe(0);
    expect((await rowOf(f.id)).status).toBe('SCANNING');
    expect((await call(lena, 'delete', `/files/${f.id}`)).status).toBe(200);
  });

  it('two complete calls at once scan once', async () => {
    const f = await put();
    clamd.state.delayMs = 200;
    const before = clamd.state.scans;
    const both = await Promise.all([complete(f.id), complete(f.id)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(clamd.state.scans - before).toBe(1);
    expect((await complete(f.id)).body.data.status).toBe('READY');
  });

  it('files from before the scanner: local work goes on, then the job scans them and keeps their links', async () => {
    delete process.env.CLAMAV_HOST;
    const [good, bad] = [await put(), await put()];
    for (const f of [good, bad]) expect((await complete(f.id)).body.data.status).toBe('READY');
    const client = await prisma.studioClient.create({ data: { creatorId: lena.creatorId, name: 'Jonas Weil' } });
    const sent = await prisma.studioInvoice.create({ data: { creatorId: lena.creatorId, clientId: client.id, status: 'SENT', sentAt: new Date(), totalCents: 100 } as never });
    await prisma.studioFile.update({ where: { id: good.id }, data: { invoiceId: sent.id } });
    await prisma.studioProfile.upsert({ where: { creatorId: lena.creatorId }, update: { logoFileId: bad.id }, create: { creatorId: lena.creatorId, logoFileId: bad.id } });
    scannerOn();
    await runStudioFileScan();
    expect(await rowOf(good.id)).toMatchObject({ status: 'READY', rescan: false, invoiceId: sent.id });

    await prisma.studioFile.update({ where: { id: bad.id }, data: { scannedAt: null } });
    clamd.state.mode = 'infected';
    expect(await runStudioFileScan()).toBe(1);
    expect((await rowOf(bad.id)).status).toBe('REJECTED');
    expect((await prisma.studioProfile.findUniqueOrThrow({ where: { creatorId: lena.creatorId } })).logoFileId).toBeNull();
  });

  it('production without a scanner: nothing becomes ready', async () => {
    delete process.env.CLAMAV_HOST;
    const f = await put();
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect((await complete(f.id)).body.data.status).toBe('SCANNING');
    } finally {
      process.env.NODE_ENV = before;
    }
    expect(await runStudioFileScan()).toBe(0);
  });
});

describe('upload in parts', () => {
  const size = 2 * PART + 1234;
  const whole = pdf(size);
  const piece = (n: number) => whole.subarray((n - 1) * PART, n * PART);
  const start = async (extra: object = {}) => {
    const r = await call(lena, 'post', '/files/multipart', { name: 'Lookbook spring.pdf', mime: 'application/pdf', sizeBytes: size, ...extra });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const row = await rowOf(r.body.data.fileId);
    return { id: row.id, key: row.storageKey, uploadId: row.uploadId!, data: r.body.data };
  };
  const sendPart = (uploadId: string, n: number, bytes = piece(n)) => uploads.get(uploadId)!.parts.set(n, bytes);

  it('goes on after a stop, joins the parts in order, and a finished file is closed', async () => {
    const f = await start();
    expect(f.data).toMatchObject({ partSize: PART, partCount: 3, doneParts: [], expiresIn: 3600 });
    expect(f.data.parts.map((p: { partNumber: number; sizeBytes: number }) => [p.partNumber, p.sizeBytes])).toEqual([[1, PART], [2, PART], [3, 1234]]);
    const link = new URL(f.data.parts[2].uploadUrl).searchParams;
    expect([link.get('partNumber'), link.get('X-Amz-SignedHeaders')]).toEqual(['3', 'content-length;host']);
    expect([...link.keys()].some((k) => /checksum/i.test(k))).toBe(false);

    sendPart(f.uploadId, 3);
    sendPart(f.uploadId, 1);
    const early = await complete(f.id);
    expect([early.status, early.body.code]).toEqual([409, 'STUDIO_FILE_PARTS_MISSING']);
    const rest = (await call(lena, 'get', `/files/${f.id}/parts`)).body.data;
    expect([rest.doneParts, rest.parts.map((p: { partNumber: number }) => p.partNumber)]).toEqual([[1, 3], [2]]);
    sendPart(f.uploadId, 2);
    expect((await complete(f.id)).body.data).toMatchObject({ status: 'READY', sizeBytes: size });
    expect(storage.joined.at(-1)).toEqual([1, 2, 3]);
    expect(objects.get(f.key)!.equals(whole)).toBe(true);

    expect((await complete(f.id)).status).toBe(200);
    expect((await call(lena, 'get', `/files/${f.id}/parts`)).body.code).toBe('STUDIO_FILE_DONE');
    expect(uploads.has(f.uploadId)).toBe(false);
  });

  it('two complete calls at once give one file', async () => {
    const f = await start();
    [1, 2, 3].forEach((n) => sendPart(f.uploadId, n));
    const both = await Promise.all([complete(f.id), complete(f.id)]);
    expect(both.map((r) => r.status), JSON.stringify(both.map((r) => r.body))).toEqual([200, 200]);
    expect(objects.get(f.key)!.length).toBe(size);
  });

  it('wrong size of a part, and a file that is not its type', async () => {
    const f = await start();
    [1, 2].forEach((n) => sendPart(f.uploadId, n));
    sendPart(f.uploadId, 3, Buffer.alloc(99));
    expect((await complete(f.id)).body.code).toBe('STUDIO_FILE_PARTS_MISSING');
    sendPart(f.uploadId, 1, Buffer.alloc(PART));
    sendPart(f.uploadId, 3);
    expect((await complete(f.id)).body.code).toBe('STUDIO_FILE_REJECTED');
    expect(objects.has(f.key)).toBe(false);
  });

  it('the limits and links are checked like for a single upload, and nothing stays open', async () => {
    const open = uploads.size;
    const bad = (body: object) => call(lena, 'post', '/files/multipart', { name: 'a', mime: 'video/mp4', sizeBytes: 100, ...body });
    expect((await bad({ sizeBytes: 500 * MB + 1 })).body.code).toBe('STUDIO_FILE_SIZE');
    expect((await bad({ mime: 'text/html' })).body.code).toBe('STUDIO_FILE_TYPE');
    const theirs = await prisma.studioClient.create({ data: { creatorId: otto.creatorId, name: 'Pia Lund' } });
    expect((await bad({ clientId: theirs.id })).status).toBe(404);
    const full = await prisma.studioFile.createManyAndReturn({ data: [1, 2, 3, 4, 5].map((n) => ({ creatorId: lena.creatorId, name: `reel ${n}.mp4`, mime: 'video/mp4', sizeBytes: 2_147_000_000, storageKey: randomUUID() })) });
    expect((await bad({ sizeBytes: 500 * MB })).body.code).toBe('STUDIO_STORAGE_FULL');
    await prisma.studioFile.deleteMany({ where: { id: { in: full.map((x) => x.id) } } });
    expect(uploads.size).toBe(open);
  });

  it("another creator's upload is not found", async () => {
    const f = await start();
    for (const [m, p] of [['get', `/files/${f.id}`], ['get', `/files/${f.id}/parts`], ['post', `/files/${f.id}/complete`], ['delete', `/files/${f.id}`]] as const) {
      expect((await call(otto, m, p)).status, p).toBe(404);
    }
    expect(uploads.has(f.uploadId)).toBe(true);
  });

  it('cancel stops it at once; a single upload has no parts', async () => {
    const f = await start();
    expect((await call(lena, 'delete', `/files/${f.id}`)).status).toBe(200);
    expect(uploads.has(f.uploadId)).toBe(false);
    expect((await complete(f.id)).status).toBe(404);
    expect((await call(lena, 'get', `/files/${f.id}/parts`)).status).toBe(404);
    const single = await ask();
    expect((await call(lena, 'get', `/files/${single.id}/parts`)).body.code).toBe('STUDIO_FILE_NOT_IN_PARTS');
  });

  it('the job aborts old unfinished uploads, and tries again when storage fails', async () => {
    const [old, fresh] = [await start(), await start()];
    await prisma.studioFile.update({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 25 * HOUR) } });
    storage.down = true;
    await runStudioFileCleanup();
    expect((await rowOf(old.id)).uploadId).toBe(old.uploadId);
    storage.down = false;
    await runStudioFileCleanup();
    expect(await prisma.studioFile.findUnique({ where: { id: old.id } })).toBeNull();
    expect([uploads.has(old.uploadId), uploads.has(fresh.uploadId)]).toEqual([false, true]);
    await removeCreatorFolder(lena.creatorId);
    expect(uploads.has(fresh.uploadId)).toBe(false);
  });
});
