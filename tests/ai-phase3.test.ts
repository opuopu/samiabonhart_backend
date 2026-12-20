import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  process.env.S3_PUBLIC_BASE_URL = 'https://cdn.test';
});

const db = vi.hoisted(() => {
  const m: Record<string, Record<string, ReturnType<typeof vi.fn>>> = {};
  const model = (...fns: string[]) => Object.fromEntries(fns.map((f) => [f, vi.fn()]));
  m.user = model('findUnique', 'updateMany');
  m.adminUser = model('findUnique');
  m.auditLog = model('create');
  m.aiLog = model('aggregate', 'create', 'count');
  m.creatorProfile = model('findUnique');
  m.booking = model('findUnique');
  m.conversation = model('findUnique');
  m.block = model('findFirst');
  m.message = model('findUnique', 'create', 'update');
  m.messageTranslation = model('findUnique', 'upsert');
  m.moderationItem = model('upsert', 'update', 'findUnique', 'findMany', 'count');
  m.portfolioItem = model('deleteMany');
  m.inspirationItem = model('deleteMany');
  const root: Record<string, unknown> = { ...m, $transaction: vi.fn(), $queryRaw: vi.fn() };
  return root as Record<string, Record<string, ReturnType<typeof vi.fn>>> & {
    $transaction: ReturnType<typeof vi.fn>;
    $queryRaw: ReturnType<typeof vi.fn>;
  };
});
vi.mock('../src/lib/prisma', () => ({ prisma: db }));

const rules = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('../src/lib/businessRules', () => ({
  getBusinessRule: vi.fn(async (k: string) => {
    if (!(k in rules)) throw new Error('missing');
    return rules[k];
  }),
  clearBusinessRuleCache: vi.fn(),
}));
const plus = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/plus', () => ({ isPlus: plus }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/lib/tell', () => ({ tell: vi.fn() }));

const storage = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../src/modules/Upload/upload.service', async (orig) => ({
  ...(await orig<typeof import('../src/modules/Upload/upload.service')>()),
  readStoredObject: storage.read,
}));

import app from '../src/app';
import { AiProvider, AiRequest, AiResult, setAiProvider } from '../src/lib/ai/provider';
import { sendMessage } from '../src/modules/Message/message.service';
import { screenMessage, screenPhoto, SCREEN_MAX_BYTES } from '../src/modules/Moderation/moderation.ai';

const token = (id: string) => jwt.sign({ id, mfa: 1000 }, 'test-secret');
const CREATOR = 'u-CREATOR';
const CLIENT = 'u-CLIENT';
const MSG = '22222222-2222-4222-8222-222222222222';

type Reply = Partial<AiResult> | Error | ((req: AiRequest) => Promise<Partial<AiResult>>);
function fakeProvider(reply: Reply): AiProvider & { calls: AiRequest[] } {
  const calls: AiRequest[] = [];
  return {
    name: 'fake',
    calls,
    available: () => true,
    complete: async (req) => {
      calls.push(req);
      if (reply instanceof Error) throw reply;
      const r = typeof reply === 'function' ? await reply(req) : reply;
      return { text: '', inputTokens: 100, outputTokens: 20, stopReason: 'end_turn', ...r };
    },
  };
}
const json = (o: unknown) => ({ text: JSON.stringify(o), json: o });
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

const booking = {
  id: 'b1', status: 'ACCEPTED', clientId: CLIENT, offerTitle: 'Reel',
  client: { id: CLIENT, displayName: 'Cli', handle: 'cli', avatarUrl: null, creator: null },
  creator: { userId: CREATOR, user: { id: CREATOR, displayName: 'Cre', handle: 'cre', avatarUrl: null, creator: null } },
};
const row = (id: string, mi: number, total = 1) => ({
  id, creatorProfileId: `cp-${id}`, displayName: `Name ${id}`, handle: `h${id}`, avatarUrl: null, skills: ['Photographer'],
  distanceM: mi * 1609.344, lat: 38.9, lng: -77.2, ratingAvg: 4.8, ratingCount: 5, online: true, featured: false, fromPriceCents: 5000, total,
});
const sqlValues = (call: unknown[]) => JSON.stringify((call[0] as { values: unknown[] }).values);

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(rules)) delete rules[k];
  Object.assign(rules, { FREE_MAX_RADIUS_MI: 30, PLUS_MAX_RADIUS_MI: 100, TEASER_MAX_COUNT: 12 });
  plus.mockResolvedValue(false);
  db.$transaction.mockImplementation((arg: unknown) => (Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => unknown)(db)));
  db.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
    id: where.id, email: `${where.id}@x.test`, deletedAt: null,
    role: where.id === 'u-ADMIN' ? 'ADMIN' : where.id === CREATOR ? 'CREATOR' : 'CLIENT',
  }));
  db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'ADMIN', totpEnabledAt: new Date(1000) });
  db.aiLog.aggregate.mockResolvedValue({ _sum: { costMicros: 0 } });
  db.aiLog.create.mockImplementation(async ({ data }: { data: object }) => ({ id: 'log1', ...data }));
  db.aiLog.count.mockResolvedValue(0);
  db.creatorProfile.findUnique.mockResolvedValue({ displayName: 'Ana', city: 'Austin', skills: ['Reels', 'Food'], languages: ['English'], gear: [], level: 'PRO' });
  db.booking.findUnique.mockResolvedValue(booking);
  db.block.findFirst.mockResolvedValue(null);
  db.message.findUnique.mockResolvedValue({ id: MSG, body: 'Hola, nos vemos a las 5', bookingId: 'b1', conversationId: null, blocked: false, senderId: CLIENT, system: false });
  db.messageTranslation.findUnique.mockResolvedValue(null);
  db.messageTranslation.upsert.mockImplementation(async ({ create }: { create: object }) => create);
  db.$queryRaw.mockResolvedValue([]);
});
afterEach(() => setAiProvider(null));

describe('bio help', () => {
  const ask = (id = CREATOR, body: object = { tone: 'professional' }) =>
    request(app).post('/api/v1/ai/bio-suggest').set('Authorization', token(id)).send(body);

  it('uses skills and city, and drops sentences with contact details', async () => {
    const p = fakeProvider({ text: 'I shoot food reels in Austin. Call me at 415 555 0199 to book.' });
    setAiProvider(p);
    const res = await ask();
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ suggestion: 'I shoot food reels in Austin.' });
    expect(p.calls[0].messages[0].content).toContain('Austin');
    expect(p.calls[0].messages[0].content).toContain('Reels, Food');
    expect(p.calls[0].model).toBe('claude-haiku-5-5');
    expect(p.calls[0].effort).toBe('low');
  });

  it('retries once when nothing clean is left', async () => {
    let n = 0;
    const p = fakeProvider(async () => ({ text: n++ === 0 ? 'DM me on instagram @ana.' : 'Friendly reels creator in Austin.' }));
    setAiProvider(p);
    const res = await ask();
    expect(res.body.data.suggestion).toBe('Friendly reels creator in Austin.');
    expect(p.calls).toHaveLength(2);
  });

  it('answers 429 AI_LIMIT_REACHED at the daily limit', async () => {
    rules.AI_BIO_DAILY = 5;
    db.aiLog.count.mockResolvedValue(5);
    const p = fakeProvider({ text: 'x' });
    setAiProvider(p);
    const res = await ask();
    expect(res.status).toBe(429);
    expect(res.body.code ?? res.body.errorCode ?? JSON.stringify(res.body)).toContain('AI_LIMIT_REACHED');
    expect(p.calls).toHaveLength(0);
    expect(db.aiLog.count.mock.calls[0][0].where).toMatchObject({ userId: CREATOR, kind: 'bio_suggest' });
  });

  it('is for creators only', async () => {
    expect((await ask(CLIENT)).status).toBe(403);
  });
});

describe('smart search', () => {
  const search = (q = 'trusted photographer under $100 today') =>
    request(app).post('/api/v1/discovery/smart-search').set('Authorization', token(CLIENT)).send({ q, lat: 38.9, lng: -77.2 });

  it('maps text to filters and runs the normal search, keeping the free radius and teasers', async () => {
    setAiProvider(fakeProvider(json({ skills: ['photographer'], maxPriceCents: 10000, availableToday: true, trustedOnly: true, mode: 'BOGUS' })));
    db.$queryRaw.mockResolvedValueOnce([row('a', 5)]).mockResolvedValueOnce([row('far', 60, 2)]);
    const res = await search();
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.interpreted).toEqual({ skills: ['photographer'], maxPriceCents: 10000, availableToday: true, trustedOnly: true });
    expect(d.radiusMi).toBe(30);
    expect(d.creators[0].id).toBe('a');
    expect(d.teasers[0]).toMatchObject({ locked: true });
    expect(JSON.stringify(d.teasers)).not.toContain('far');
    expect(sqlValues(db.$queryRaw.mock.calls[0])).toContain('%photographer%');
    expect(sqlValues(db.$queryRaw.mock.calls[0])).toContain('10000');
  });

  it('falls back to plain text search when the AI fails', async () => {
    setAiProvider(fakeProvider(new Error('boom')));
    const res = await search('ana');
    expect(res.status).toBe(200);
    expect(res.body.data.interpreted).toBeNull();
    expect(sqlValues(db.$queryRaw.mock.calls[0])).toContain('%ana%');
  });

  it('falls back without calling the AI at the daily limit or when AI is off', async () => {
    const p = fakeProvider(json({ skills: ['x'] }));
    setAiProvider(p);
    rules.AI_SEARCH_DAILY = 30;
    db.aiLog.count.mockResolvedValue(30);
    expect((await search()).body.data.interpreted).toBeNull();
    db.aiLog.count.mockResolvedValue(0);
    rules.AI_ENABLED = false;
    expect((await search()).body.data.interpreted).toBeNull();
    expect(p.calls).toHaveLength(0);
  });
});

describe('translation', () => {
  const tr = (id = CLIENT, body: object = { target: 'en' }) =>
    request(app).post(`/api/v1/messages/${MSG}/translate`).set('Authorization', token(id)).send(body);

  it('only conversation participants can translate', async () => {
    const p = fakeProvider(json({ sourceLang: 'es', text: 'Hi' }));
    setAiProvider(p);
    expect((await tr('u-OTHER')).status).toBe(403);
    expect(p.calls).toHaveLength(0);
  });

  it('translates, redacts and caches', async () => {
    db.message.findUnique.mockResolvedValue({ id: MSG, body: 'Llámame al +1 415 555 0199', bookingId: 'b1', conversationId: null, blocked: false });
    const p = fakeProvider(json({ sourceLang: 'es', text: 'Call me at [phone]' }));
    setAiProvider(p);
    const res = await tr(CREATOR);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ text: 'Call me at [phone]', sourceLang: 'es', targetLang: 'en' });
    expect(p.calls[0].messages[0].content).not.toContain('555');
    expect(db.messageTranslation.upsert.mock.calls[0][0].where).toEqual({ messageId_targetLang: { messageId: MSG, targetLang: 'en' } });
  });

  it('a cache hit costs no AI call; target defaults to Accept-Language', async () => {
    db.messageTranslation.findUnique.mockResolvedValue({ text: 'Olá', sourceLang: 'es', targetLang: 'pt-br' });
    const p = fakeProvider(json({}));
    setAiProvider(p);
    const res = await request(app).post(`/api/v1/messages/${MSG}/translate`).set('Authorization', token(CLIENT)).set('Accept-Language', 'pt-BR,pt;q=0.9').send({});
    expect(res.body.data).toMatchObject({ text: 'Olá', targetLang: 'pt-br', cached: true });
    expect(db.messageTranslation.findUnique.mock.calls[0][0].where).toEqual({ messageId_targetLang: { messageId: MSG, targetLang: 'pt-br' } });
    expect(p.calls).toHaveLength(0);
    expect(db.aiLog.create).not.toHaveBeenCalled();
  });

  it('answers 429 at the daily limit', async () => {
    rules.AI_TRANSLATE_DAILY = 50;
    db.aiLog.count.mockResolvedValue(50);
    setAiProvider(fakeProvider(json({ sourceLang: 'es', text: 'x' })));
    expect((await tr()).status).toBe(429);
  });
});

describe('screening', () => {
  const FLAG = { flag: true, category: 'SCAM', severity: 'HIGH', reason: 'Asks to pay outside the app.' };

  it('a flagged message goes to the queue as AI / OPEN and nothing is hidden', async () => {
    setAiProvider(fakeProvider(json(FLAG)));
    const v = await screenMessage(MSG);
    expect(v).toMatchObject({ flag: true, category: 'SCAM' });
    const arg = db.moderationItem.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({ messageId: MSG });
    expect(arg.create).toMatchObject({ ownerId: CLIENT, kind: 'message', source: 'AI', aiStatus: 'OPEN', aiCategory: 'SCAM', aiSeverity: 'HIGH' });
    expect(arg.create.status).toBeUndefined();
    expect(arg.update.status).toBeUndefined();
    expect(db.message.update).not.toHaveBeenCalled();
  });

  it('a clean message is not queued', async () => {
    setAiProvider(fakeProvider(json({ flag: false, category: 'OTHER', severity: 'LOW', reason: 'ok' })));
    await screenMessage(MSG);
    expect(db.moderationItem.upsert).not.toHaveBeenCalled();
  });

  it('skips when the rule is off or AI is off', async () => {
    const p = fakeProvider(json(FLAG));
    setAiProvider(p);
    rules.AI_SCREEN_MESSAGES = false;
    expect(await screenMessage(MSG)).toBeNull();
    rules.AI_SCREEN_MESSAGES = true;
    rules.AI_ENABLED = false;
    expect(await screenMessage(MSG)).toBeNull();
    expect(p.calls).toHaveLength(0);
  });

  it('sending a message never waits for screening, and a failing check is swallowed', async () => {
    db.message.create.mockResolvedValue({ id: MSG, bookingId: 'b1', senderId: CLIENT, body: 'hi' });
    setAiProvider(fakeProvider(() => new Promise(() => undefined)));
    const out = await sendMessage('b1', CLIENT, 'hi');
    expect(out.sent).toBe(true);
    setAiProvider(fakeProvider(new Error('down')));
    expect((await sendMessage('b1', CLIENT, 'hi')).sent).toBe(true);
    await flush();
    expect(db.moderationItem.upsert).not.toHaveBeenCalled();
  });

  it('photos go to the model as a base64 image; big files and deliveries are skipped', async () => {
    const p = fakeProvider(json({ ...FLAG, category: 'NUDITY' }));
    setAiProvider(p);
    storage.read.mockResolvedValue({ bytes: Buffer.from('img'), contentType: 'image/jpeg' });
    const url = `https://cdn.test/users/${CREATOR}/portfolio/a.jpg`;
    await screenPhoto(CREATOR, url, 'portfolio');
    expect(storage.read).toHaveBeenCalledWith(`users/${CREATOR}/portfolio/a.jpg`, SCREEN_MAX_BYTES);
    expect(p.calls[0].messages[0].images).toEqual([{ mediaType: 'image/jpeg', base64: Buffer.from('img').toString('base64') }]);
    expect(db.moderationItem.upsert.mock.calls[0][0].create).toMatchObject({ storageKey: `users/${CREATOR}/portfolio/a.jpg`, source: 'AI', aiCategory: 'NUDITY', aiStatus: 'OPEN' });
    expect(db.moderationItem.upsert.mock.calls[0][0].update.status).toBeUndefined();

    storage.read.mockResolvedValue(null);
    expect(await screenPhoto(CREATOR, url, 'avatar')).toBeNull();
    expect(await screenPhoto(CREATOR, `https://cdn.test/users/${CREATOR}/delivery/b.jpg`, 'delivery')).toBeNull();
    expect(p.calls).toHaveLength(1);
  });
});

describe('admin moderation queue', () => {
  it('filters by source=AI and returns the AI fields', async () => {
    db.moderationItem.findMany.mockResolvedValue([
      { id: 'i1', storageKey: null, messageId: MSG, source: 'AI', aiCategory: 'SCAM', aiSeverity: 'HIGH', aiReason: 'r', aiStatus: 'OPEN', message: { id: MSG, body: 'pay me' } },
    ]);
    db.moderationItem.count.mockResolvedValue(1);
    const res = await request(app).get('/api/v1/admin/moderation?source=ai&aiStatus=OPEN').set('Authorization', token('u-ADMIN'));
    expect(res.status).toBe(200);
    expect(db.moderationItem.findMany.mock.calls[0][0].where).toMatchObject({ source: 'AI', aiStatus: 'OPEN' });
    expect(res.body.data[0]).toMatchObject({ url: null, aiCategory: 'SCAM', aiSeverity: 'HIGH', aiReason: 'r', aiStatus: 'OPEN' });
  });

  it('dismiss closes the AI flag only, with an audit row', async () => {
    db.moderationItem.findUnique.mockResolvedValue({ id: 'i1', storageKey: 'users/x/portfolio/a.jpg', aiStatus: 'OPEN', status: 'OK' });
    db.moderationItem.update.mockImplementation(async ({ data }: { data: object }) => ({ id: 'i1', storageKey: 'users/x/portfolio/a.jpg', ...data }));
    const res = await request(app).post('/api/v1/admin/moderation/i1/dismiss').set('Authorization', token('u-ADMIN'));
    expect(res.status).toBe(200);
    expect(db.moderationItem.update.mock.calls[0][0].data).toEqual({ aiStatus: 'DISMISSED', reviewedById: 'a1' });
    expect(db.auditLog.create.mock.calls[0][0].data.action).toBe('MODERATION_AI_DISMISS');
    expect(db.portfolioItem.deleteMany).not.toHaveBeenCalled();
  });
});
