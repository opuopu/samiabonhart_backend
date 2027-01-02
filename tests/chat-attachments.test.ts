import { randomUUID } from 'crypto';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import sharp from 'sharp';
import { deflateSync } from 'zlib';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeClamd } from './helpers/fakeClamd';

const h = vi.hoisted(() => ({ store: new Map<string, Buffer>(), emit: vi.fn(), notify: vi.fn(), violation: vi.fn(), moderate: vi.fn(), rules: {} as Record<string, unknown> }));
const db = vi.hoisted(() => ({
  booking: { findUnique: vi.fn(), count: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
  conversation: { findUnique: vi.fn(), findMany: vi.fn() },
  block: { findFirst: vi.fn() },
  message: { create: vi.fn(), count: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn() },
  attachment: { count: vi.fn(), createMany: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn() },
  supportTicket: { findUnique: vi.fn(), update: vi.fn() },
  supportMessage: { create: vi.fn() },
  report: { findFirst: vi.fn(), create: vi.fn(), findMany: vi.fn(), count: vi.fn() },
  moderationItem: { findUnique: vi.fn(), update: vi.fn(), upsert: vi.fn() },
  auditLog: { create: vi.fn() },
  pendingUpload: { create: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn().mockResolvedValue(true) }));
vi.mock('../src/lib/notify', () => ({ notify: (...a: unknown[]) => h.notify(...a) }));
vi.mock('../src/lib/ruleNumber', async (actual) => ({ ...(await actual<object>()), ruleBool: async (k: string) => h.rules[k] ?? true }));
vi.mock('../src/modules/Strike/violation.service', () => ({ recordViolation: h.violation }));
vi.mock('../src/modules/AiTools/aiTools.service', () => ({ classifyReportLater: vi.fn() }));
vi.mock('../src/modules/Moderation/moderation.ai', () => ({ screenMessageLater: vi.fn(), screenPhotoLater: h.moderate }));
vi.mock('../src/realtime/io', async (actual) => ({ ...(await actual<object>()), emitToRoom: (...a: unknown[]) => h.emit(...a) }));
vi.mock('../src/modules/Upload/upload.service', async (actual) => ({
  ...(await actual<object>()),
  readStoredObject: async (key: string, max: number) => {
    const bytes = h.store.get(key);
    if (!bytes) throw Object.assign(new Error('gone'), { name: 'NoSuchKey' });
    return bytes.length > max ? null : { bytes, contentType: 'image/jpeg' };
  },
  putStoredObject: async (key: string, bytes: Buffer) => void h.store.set(key, bytes),
}));

import { isPlus } from '../src/lib/plus';
import { AdminService } from '../src/modules/Admin/admin.service';
import { checkFileName, fileName } from '../src/modules/Attachment/attachment.name';
import { pdfProblem } from '../src/modules/Attachment/attachment.pdf';
import { runAttachmentScans } from '../src/modules/Attachment/attachment.scan';
import { attachmentsField } from '../src/modules/Attachment/attachment.validation';
import * as M from '../src/modules/Message/message.service';
import { sendMessageSchema } from '../src/modules/Message/message.validation';
import { setModerationProvider } from '../src/modules/Moderation/moderation.provider';
import { ModerationAdminService } from '../src/modules/Moderation/moderation.service';
import { ReportService } from '../src/modules/Report/report.service';
import { SupportService } from '../src/modules/Support/support.service';
import { s3, signedReadUrl, UploadService } from '../src/modules/Upload/upload.service';

const CLIENT = '11111111-1111-4111-8111-111111111111';
const CREATOR = '22222222-2222-4222-8222-222222222222';
const MB = 1024 * 1024;
const person = (id: string) => ({ id, displayName: 'Ana', handle: 'ana', avatarUrl: null, creator: null });
const booking = (status: string) => ({ id: 'b1', status, clientId: CLIENT, creatorId: 'cp1', offerTitle: 'Reel', client: person(CLIENT), creator: { userId: CREATOR, user: person(CREATOR) } });
const photo = (width = 2400, height = 1200) => sharp({ create: { width, height, channels: 3, background: '#457' } });

/** An upload by this person, as the phone leaves it in storage. */
function upload(bytes: Buffer, ext = 'jpg', purpose = 'chat', owner = CLIENT) {
  const key = `users/${owner}/${purpose}/${randomUUID()}.${ext}`;
  h.store.set(key, bytes);
  return key;
}
const jpg = async (purpose = 'chat', owner = CLIENT) => upload(await photo().jpeg().toBuffer(), 'jpg', purpose, owner);
async function pdf(change?: (d: PDFDocument) => unknown, useObjectStreams = true) {
  const d = await PDFDocument.create();
  d.addPage().drawText('Shot list');
  await change?.(d);
  return Buffer.from(await d.save({ useObjectStreams }));
}
const withRows = ({ data, include }: any) => ({ id: 'm1', createdAt: new Date(), ...data, ...(include ? { attachments: data.attachments?.create ?? [] } : {}) });
const send = (files: { key: string; name?: string }[], text = '') => M.sendMessage('b1', CLIENT, text, files) as Promise<any>;

for (const [k, v] of Object.entries({ S3_ENDPOINT: 'https://storage.example.test', S3_BUCKET: 'media', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret', S3_PUBLIC_BASE_URL: '', CLAMAV_HOST: '' })) process.env[k] = v;

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(s3(), 'send').mockImplementation((async (c: any) => {
    for (const o of c.input.Delete?.Objects ?? []) h.store.delete(o.Key);
    return {};
  }) as never);
  h.store.clear();
  h.rules = {};
  process.env.CLAMAV_HOST = '';
  h.notify.mockResolvedValue(null);
  vi.mocked(isPlus).mockResolvedValue(true);
  db.booking.findUnique.mockResolvedValue(booking('ACCEPTED'));
  db.booking.count.mockResolvedValue(1);
  db.block.findFirst.mockResolvedValue(null);
  db.attachment.count.mockResolvedValue(0);
  db.attachment.updateMany.mockResolvedValue({ count: 1 });
  db.message.create.mockImplementation(async (a) => withRows(a));
  db.supportMessage.create.mockImplementation(async (a) => withRows(a));
  db.report.create.mockImplementation(async (a) => withRows(a));
  db.$transaction.mockImplementation(async (x: any) => (Array.isArray(x) ? Promise.all(x) : x(db)));
});

describe('sending files in a chat', () => {
  it('the photo scan gets an address that opens the stored photo, not the open media route', async () => {
    const scanImage = vi.fn().mockResolvedValue([]);
    db.moderationItem.upsert.mockImplementation(async ({ create }: any) => ({ id: 'i1', status: 'PENDING', ...create }));
    setModerationProvider({ name: 'fake', scanImage });
    try {
      await send([{ key: await jpg() }]);
      await vi.waitFor(() => expect(scanImage).toHaveBeenCalledTimes(1));
    } finally {
      setModerationProvider(undefined);
    }
    const [{ key, url }] = scanImage.mock.calls[0];
    expect(h.store.has(key)).toBe(true);
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe(`https://storage.example.test/media/${key}`);
    expect(u.searchParams.get('X-Amz-Signature')).toBeTruthy();
  });

  it('stores a small JPEG without EXIF or place, deletes the upload and signs the address', async () => {
    const original = await photo(3000, 2000).withExif({ IFD0: { Make: 'SecretCam' }, IFD3: { GPSLatitude: '40/1 42/1 0/1', GPSLatitudeRef: 'N' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const key = upload(original);
    const { sent, message } = await send([{ key, name: 'sofa.jpeg' }]);
    expect(sent).toBe(true);
    const [a] = message.attachments;
    expect(a).toMatchObject({ kind: 'image', name: 'sofa.jpg', status: 'READY', width: 1067, height: 1600 });
    expect(Object.keys(a).sort()).toEqual(['height', 'id', 'kind', 'name', 'sizeBytes', 'status', 'url', 'width']);
    expect(h.store.has(key)).toBe(false);
    const [[storedKey, bytes]] = [...h.store];
    const meta = await sharp(bytes).metadata();
    expect([meta.format, meta.exif, meta.xmp, meta.orientation]).toEqual(['jpeg', undefined, undefined, undefined]);
    expect(bytes.includes('SecretCam')).toBe(false);
    const url = new URL(a.url);
    expect(url.pathname).toBe(`/media/${storedKey}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('3600');
    expect(await signedReadUrl(storedKey)).toBeNull(); // the open media route does not know it
    expect(h.emit).toHaveBeenCalledWith('thread:b1', 'message:new', message);
    expect(h.moderate).toHaveBeenCalledWith(CLIENT, expect.stringContaining(storedKey), 'chat');
  });

  it('names the files in the push when there is no text', async () => {
    await send([{ key: await jpg() }]);
    await send([{ key: await jpg() }, { key: await jpg() }, { key: await jpg() }]);
    await send([{ key: upload(await pdf(), 'pdf'), name: 'shot list.pdf' }]);
    await send([{ key: await jpg() }], 'Like this');
    expect(h.notify.mock.calls.map((c) => c[3].body)).toEqual(['Photo', '3 photos', 'File: shot list.pdf', 'Like this']);
  });

  it('a message with only text is saved and answered as before', async () => {
    const r = await M.sendMessage('b1', CLIENT, 'Hello') as any;
    expect(db.message.create).toHaveBeenCalledWith({ data: { bookingId: 'b1', senderId: CLIENT, body: 'Hello' } });
    expect(r.message).toMatchObject({ body: 'Hello', attachments: [] });
    expect(sendMessageSchema.safeParse({ body: { body: 'Hello' } }).success).toBe(true);
    expect(sendMessageSchema.safeParse({ body: { body: '  ' } }).success).toBe(false);
    expect(sendMessageSchema.safeParse({ body: {} }).success).toBe(false);
    expect(attachmentsField.safeParse(Array(5).fill({ key: 'k', name: 'n' })).success).toBe(false);
  });
});

describe('who may send and when', () => {
  const nothingSaved = () => expect(db.message.create).not.toHaveBeenCalled();

  it('not someone else, not when blocked, not in a closed chat', async () => {
    const files = [{ key: await jpg() }];
    await expect(M.sendMessage('b1', 'stranger', '', files)).rejects.toMatchObject({ statusCode: 403 });
    db.booking.findUnique.mockResolvedValue(booking('CANCELLED_BY_CLIENT'));
    await expect(send(files)).rejects.toThrow('closed');
    db.booking.findUnique.mockResolvedValue(booking('ACCEPTED'));
    db.block.findFirst.mockResolvedValue({ blockerId: CREATOR });
    await expect(send(files)).rejects.toThrow('cannot message');
    nothingSaved();
  });

  it('not before the booking is accepted, in both kinds of chat', async () => {
    db.booking.findUnique.mockResolvedValue(booking('REQUESTED'));
    await expect(send([{ key: await jpg() }])).rejects.toMatchObject({ statusCode: 403, code: 'CHAT_ATTACH_LATER' });
    db.conversation.findUnique.mockResolvedValue({ id: 'c1', clientId: CLIENT, creatorId: 'cp1', bookingId: null, client: person(CLIENT), creator: { userId: CREATOR, user: person(CREATOR) } });
    db.booking.count.mockResolvedValue(0);
    const files = [{ key: await jpg() }];
    await expect(M.sendConversationMessage('c1', CLIENT, '', files)).rejects.toMatchObject({ code: 'CHAT_ATTACH_LATER' });
    nothingSaved();
    db.booking.count.mockResolvedValue(1);
    expect((await M.sendConversationMessage('c1', CLIENT, '', files)).sent).toBe(true);
  });

  it('not when the rule is off', async () => {
    h.rules.CHAT_ATTACHMENTS_ENABLED = false;
    await expect(send([{ key: await jpg() }])).rejects.toMatchObject({ statusCode: 403, code: 'CHAT_ATTACH_OFF' });
    db.message.findMany.mockResolvedValue([]);
    expect((await M.listMessages('b1', CLIENT, { limit: 5 })).canAttach).toBe(false);
    h.rules.CHAT_ATTACHMENTS_ENABLED = true;
    expect((await M.listMessages('b1', CLIENT, { limit: 5 })).canAttach).toBe(true);
  });

  it("not another person's file, another purpose, a stored file or a made-up key", async () => {
    const own = `users/${CLIENT}`;
    for (const key of [await jpg('chat', CREATOR), await jpg('support'), `${own}/attachments/${randomUUID()}.jpg`, `${own}/chat/../avatar/${randomUUID()}.jpg`, 'x']) {
      await expect(send([{ key }])).rejects.toMatchObject({ statusCode: 400 });
    }
    nothingSaved();
  });

  it('not the same file twice, also when both are sent at once', async () => {
    const key = await jpg();
    await expect(send([{ key }, { key }])).rejects.toThrow('already sent');
    db.attachment.count.mockResolvedValue(1);
    await expect(send([{ key }])).rejects.toThrow('already sent');
    db.attachment.count.mockResolvedValue(0);
    db.message.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    await expect(send([{ key }])).rejects.toThrow('already sent');
    expect([...h.store.keys()]).toEqual([key]); // nothing left behind
  });
});

describe('what is inside a file', () => {
  it('goes by the bytes, not by the name', async () => {
    const video = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200)]);
    await expect(send([{ key: upload(video) }])).rejects.toThrow('Send finished work with Deliver files.');
    await expect(send([{ key: upload(Buffer.from('<html><script>')) }])).rejects.toMatchObject({ statusCode: 400 });
    await expect(send([{ key: upload(Buffer.from('MZ program'), 'pdf') }])).rejects.toMatchObject({ statusCode: 400 });
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(200)]);
    await expect(send([{ key: upload(heic, 'heic') }])).rejects.toThrow('JPG or PNG');
    await expect(send([{ key: upload(Buffer.alloc(10 * MB + 1, 1)) }])).rejects.toThrow('too large');
    await expect(send([{ key: `users/${CLIENT}/chat/${randomUUID()}.jpg` }])).rejects.toThrow('did not arrive');
    expect((await send([{ key: upload(await pdf(), 'jpg'), name: 'plan.jpg' }])).message.attachments[0]).toMatchObject({ kind: 'pdf', name: 'plan.pdf' });
  });

  it('one bad file stops the message and keeps nothing', async () => {
    const good = await jpg();
    await expect(send([{ key: good }, { key: upload(Buffer.from('nothing')) }])).rejects.toMatchObject({ statusCode: 400 });
    expect([...h.store.keys()].some((k) => k.includes('/attachments/'))).toBe(false);
    expect(h.store.has(good)).toBe(true);
    expect(db.message.create).not.toHaveBeenCalled();
  });

  it('a plain PDF passes, also with a link to a page about JavaScript', async () => {
    const link = (d: PDFDocument) => d.getPage(0).node.set(PDFName.of('Annots'), d.context.obj([{ Type: 'Annot', Subtype: 'Link', A: { S: 'URI', URI: PDFString.of('https://site.test/Web/JavaScript') } }]));
    for (const packed of [true, false]) {
      expect(pdfProblem(await pdf(undefined, packed))).toBeNull();
      expect(pdfProblem(await pdf(link, packed))).toBeNull();
    }
  });

  it('refuses a PDF with a password, scripts, a program start or files inside', async () => {
    const launch = (d: PDFDocument) => d.catalog.set(PDFName.of('OpenAction'), d.context.obj({ S: 'Launch', F: 'x' }));
    for (const packed of [true, false]) {
      expect(pdfProblem(await pdf((d) => d.addJavaScript('a', 'app.alert(1)'), packed))).toBe('ACTIVE');
      expect(pdfProblem(await pdf((d) => d.attach(Buffer.from('MZ'), 'a.exe'), packed))).toBe('ACTIVE');
      expect(pdfProblem(await pdf(launch, packed))).toBe('ACTIVE');
    }
    const raw = (s: string) => Buffer.from(`%PDF-1.7\n${s}\n%%EOF`, 'latin1');
    expect(pdfProblem(raw('1 0 obj <</S/J#61vaScript/JS(x)>> endobj'))).toBe('ACTIVE');
    expect(pdfProblem(raw('trailer <</Root 1 0 R/Encrypt 5 0 R>>'))).toBe('LOCKED');
    const key = upload(raw('trailer <</Encrypt 5 0 R>>'), 'pdf');
    await expect(send([{ key }])).rejects.toThrow('password');
  });

  it('refuses packed objects it cannot read, and ones that unpack to a huge size', () => {
    const packed = (dict: string, data: Buffer) => Buffer.concat([Buffer.from(`%PDF-1.7\n1 0 obj <</Type/ObjStm/N 1/First 4${dict}>>\nstream\n`), data, Buffer.from('\nendstream')]);
    const script = Buffer.from('7 0 <</S/JavaScript/JS(x)>>');
    expect(pdfProblem(packed('/Filter/FlateDecode', deflateSync(script)))).toBe('ACTIVE');
    expect(pdfProblem(packed('/Filter[/FlateDecode/ASCIIHexDecode]', deflateSync(Buffer.from(script.toString('hex')))))).toBe('UNREADABLE');
    expect(pdfProblem(packed('/Filter/LZWDecode', Buffer.from('packed in another way')))).toBe('UNREADABLE');
    expect(pdfProblem(packed('/Filter/FlateDecode', deflateSync(Buffer.alloc(60 * MB))))).toBe('UNREADABLE');
  });
});

describe('file names', () => {
  it('a name with contact details stops the message and counts, like text', async () => {
    const r = await send([{ key: await jpg(), name: 'call me 555 123 4567.jpg' }]);
    expect(r).toMatchObject({ sent: false, reasons: expect.arrayContaining(['phone']) });
    expect(h.violation).toHaveBeenCalledWith(CLIENT, 'CHAT', expect.any(Array));
    expect(db.message.create).not.toHaveBeenCalled();
    expect(checkFileName('ana@mail.com.pdf').reasons).toContain('email');
    expect(checkFileName('text_me.pdf').reasons).toContain('off_app_phrase');
  });

  it.each(['IMG_20270102_123456.jpg', 'PXL_20270102_123456789.jpg', '1000012345.jpg', 'Screenshot_20270102-123456_Instagram.jpg', 'WhatsApp Image 2027-01-02 at 12.34.56.jpeg', '12345678-1234-4123-8123-123456789012.jpg', 'Invoice 20270102.pdf'])(
    'a name the phone made is no strike: %s', (name) => expect(checkFileName(name).reasons).toEqual([]));

  it('a number as the whole name is not shown', () => expect(checkFileName('5551234567.jpg').name).toBe(''));
  it('always ends in the real type', () => {
    expect(fileName('offer.exe', 'pdf')).toBe('offer.exe.pdf');
    expect(fileName('..\\a/b\u202e.png', 'image')).toBe('..-a-b.jpg');
    expect(fileName('', 'image')).toBe('Photo.jpg');
  });
});

describe('virus scan', () => {
  let clam: Awaited<ReturnType<typeof fakeClamd>>;
  afterAll(async () => { await (clam as any)?.close?.(); });
  const on = async () => {
    clam ??= await fakeClamd();
    process.env.CLAMAV_HOST = '127.0.0.1';
    process.env.CLAMAV_PORT = String((clam as any).port);
  };
  const row = { id: 'a1', ownerId: CLIENT, kind: 'pdf', name: 'x.pdf', messageId: 'm1', storageKey: `users/${CLIENT}/attachments/a1.pdf`, scanTries: 1, sizeBytes: 4, width: null, height: null };

  it('clean is READY, a virus is refused, no answer waits without an address', async () => {
    await on();
    const state = (clam as any).state;
    const key = async () => [{ key: upload(await pdf(), 'pdf') }];
    state.mode = 'clean';
    expect((await send(await key())).message.attachments[0].status).toBe('READY');
    state.mode = 'infected';
    await expect(send(await key())).rejects.toThrow('virus');
    state.mode = 'hangup';
    expect((await send(await key())).message.attachments[0]).toMatchObject({ status: 'CHECKING', url: null });
  });

  it('in production without a scanner a PDF is refused, also one that was uploaded as a photo', async () => {
    const list = () => M.listMessages('b1', CLIENT, { limit: 5 });
    db.message.findMany.mockResolvedValue([]);
    expect(await list()).toMatchObject({ canAttach: true, canAttachPdf: true });
    vi.stubEnv('NODE_ENV', 'production');
    try {
      expect(await list()).toMatchObject({ canAttach: true, canAttachPdf: false });
      await expect(send([{ key: upload(await pdf(), 'jpg') }])).rejects.toMatchObject({ statusCode: 409, code: 'ATTACH_PDF_OFF' });
      expect((await send([{ key: await jpg() }])).sent).toBe(true);
      await on();
      expect(await list()).toMatchObject({ canAttachPdf: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('the job finishes what waits', async () => {
    await on();
    const run = async (mode: string) => {
      (clam as any).state.mode = mode;
      h.store.set(row.storageKey, Buffer.from('%PDF'));
      db.attachment.findFirst.mockResolvedValueOnce({ id: 'a1' }).mockResolvedValue(null);
      db.attachment.findUnique.mockResolvedValue(row);
      db.message.findUnique.mockResolvedValue({ id: 'm1', bookingId: 'b1', blocked: false, attachments: [] });
      await runAttachmentScans();
      return db.attachment.updateMany.mock.calls.at(-1)![0].data.status;
    };
    expect(await run('clean')).toBe('READY');
    expect(h.emit).toHaveBeenCalledWith('thread:b1', 'message:updated', expect.objectContaining({ id: 'm1' }));
    expect(await run('infected')).toBe('REMOVED');
    expect(h.store.has(row.storageKey)).toBe(false);
    expect(await run('hangup')).toBeUndefined();
  });
});

describe('uploads', () => {
  const sign = (purpose: any, contentType: string, sizeBytes = MB) => UploadService.createPresignedUpload(CLIENT, { purpose, contentType, sizeBytes });
  it.each(['chat', 'support', 'report'])('%s takes photos and PDF up to 10 MB and no video', async (purpose) => {
    for (const type of ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']) {
      const r = await sign(purpose, type, 10 * MB);
      expect(r.publicUrl).toBeNull();
      expect(await signedReadUrl(r.key)).toBeNull();
      await expect(sign(purpose, type, 10 * MB + 1)).rejects.toMatchObject({ statusCode: 400 });
    }
    await expect(sign(purpose, 'video/mp4')).rejects.toMatchObject({ statusCode: 400 });
    await expect(sign(purpose, 'application/zip')).rejects.toMatchObject({ statusCode: 400 });
  });
  it('a video for a chat points to Deliver files', () => expect(sign('chat', 'video/mp4')).rejects.toThrow('Send finished work with Deliver files.'));
});

describe('help tickets and reports', () => {
  it('only the owner of a ticket can add files', async () => {
    db.supportTicket.findUnique.mockResolvedValue({ id: 't1', userId: CLIENT, messages: [] });
    await expect(SupportService.addMessage(CREATOR, 't1', '', [{ key: await jpg('support', CREATOR) }])).rejects.toMatchObject({ statusCode: 404 });
    const out = await SupportService.addMessage(CLIENT, 't1', '', [{ key: await jpg('support'), name: 'my number 555 123 4567.jpg' }]);
    expect(out.attachments[0]).toMatchObject({ kind: 'image', name: 'my number 555 123 4567.jpg', url: expect.stringContaining('X-Amz-Signature') });
    expect(h.moderate).not.toHaveBeenCalled();
  });

  it('a report keeps its files, a repeat adds to it, and only the admin list shows them', async () => {
    await ReportService.create(CLIENT, { bookingId: 'b1', targetUserId: CREATOR, reason: 'NO_SHOW', attachments: [{ key: await jpg('report') }] });
    const [file] = db.report.create.mock.calls[0][0].data.attachments.create;
    db.report.findFirst.mockResolvedValue({ id: 'r1' });
    await ReportService.create(CLIENT, { bookingId: 'b1', targetUserId: CREATOR, reason: 'NO_SHOW', attachments: [{ key: await jpg('report') }] });
    expect(db.attachment.createMany.mock.calls[0][0].data[0]).toMatchObject({ reportId: 'r1', ownerId: CLIENT });
    db.report.findMany.mockResolvedValue([{ id: 'r1', attachments: [file] }]);
    db.report.count.mockResolvedValue(1);
    const { rows } = await AdminService.listReports({ skip: 0, limit: 10 } as any, {});
    expect(rows[0].attachments[0].url).toContain('/attachments/');
    expect(rows[0].attachments[0]).not.toHaveProperty('storageKey');
  });
});

it('a photo removed by an admin stays in the chat as REMOVED without an address', async () => {
  const storageKey = `users/${CLIENT}/attachments/${randomUUID()}.jpg`;
  const item = { id: 'i1', ownerId: CLIENT, storageKey, messageId: null, kind: 'chat', aiStatus: null };
  db.moderationItem.findUnique.mockResolvedValue(item);
  db.moderationItem.update.mockResolvedValue(item);
  db.attachment.findUnique.mockResolvedValue({ messageId: 'm1' });
  db.message.findUnique.mockResolvedValue({ id: 'm1', bookingId: 'b1', blocked: false, attachments: [{ id: 'a', kind: 'image', name: 'a.jpg', status: 'REMOVED', storageKey }] });
  const out = await ModerationAdminService.remove('admin', 'i1');
  expect(out.url).toContain('X-Amz-Signature');
  expect(db.attachment.updateMany).toHaveBeenCalledWith({ where: { storageKey }, data: { status: 'REMOVED' } });
  expect(h.emit).toHaveBeenCalledWith('thread:b1', 'message:updated', expect.objectContaining({ attachments: [expect.objectContaining({ status: 'REMOVED', url: null })] }));
});
