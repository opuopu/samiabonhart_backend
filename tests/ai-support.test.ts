import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

type Fn = ReturnType<typeof vi.fn>;
const db = vi.hoisted(() => {
  const m: Record<string, Record<string, ReturnType<typeof vi.fn>>> = {};
  const model = (...fns: string[]) => Object.fromEntries(fns.map((f) => [f, vi.fn()]));
  m.user = model('findUnique', 'update');
  m.violation = model('create');
  m.adminUser = model('findUnique');
  m.auditLog = model('create');
  m.aiLog = model('aggregate', 'create', 'count', 'findMany', 'findUnique');
  m.aiConversation = model('findUnique', 'create', 'update');
  m.aiMessage = model('count', 'findMany', 'create');
  m.supportTicket = model('create', 'findUnique', 'findMany', 'count', 'update');
  m.supportMessage = model('create');
  m.booking = model('count');
  m.report = model('create', 'findUnique', 'update', 'findFirst');
  const root: Record<string, unknown> = { ...m, $transaction: vi.fn() };
  return root as Record<string, Record<string, ReturnType<typeof vi.fn>>> & { $transaction: ReturnType<typeof vi.fn> };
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

const tell = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/tell', () => ({ tell }));

import app from '../src/app';
import { AiProvider, AiRequest, AiResult, costMicros, getAiProvider, setAiProvider } from '../src/lib/ai/provider';
import { redact } from '../src/lib/ai/redact';
import { installAiProvider } from '../src/lib/ai/anthropicProvider';
import { ReportService } from '../src/modules/Report/report.service';

const token = (role: string, id = `u-${role}`) => jwt.sign({ id, mfa: 1000 }, 'test-secret');
const ME = 'u-CLIENT';
const OTHER = 'u-OTHER';
const CONV = '11111111-1111-4111-8111-111111111111';

function fakeProvider(reply: Partial<AiResult> | Error): AiProvider & { calls: AiRequest[] } {
  const calls: AiRequest[] = [];
  return {
    name: 'fake',
    calls,
    available: () => true,
    complete: async (req) => {
      calls.push(req);
      if (reply instanceof Error) throw reply;
      return { text: '', inputTokens: 1000, outputTokens: 200, stopReason: 'end_turn', ...reply };
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(rules)) delete rules[k];
  db.$transaction.mockImplementation((arg: unknown) => (Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => unknown)(db)));
  db.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
    id: where.id, email: `${where.id}@x.test`, role: where.id === 'u-ADMIN' ? 'ADMIN' : 'CLIENT', deletedAt: null,
  }));
  db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'ADMIN', totpEnabledAt: new Date(1000) });
  db.aiLog.aggregate.mockResolvedValue({ _sum: { costMicros: 0 } });
  db.aiLog.create.mockImplementation(async ({ data }: { data: object }) => ({ id: 'log1', ...data }));
  db.aiMessage.count.mockResolvedValue(0);
  db.aiMessage.findMany.mockResolvedValue([]);
  db.aiConversation.create.mockResolvedValue({ id: CONV, userId: ME });
  db.aiMessage.create.mockImplementation(async ({ data }: { data: object }) => ({ id: 'm1', createdAt: new Date(), ...data }));
  db.supportTicket.create.mockImplementation(async ({ data }: { data: { subject: string } }) => ({ id: 't1', status: 'OPEN', subject: data.subject, createdAt: new Date() }));
});
afterEach(() => setAiProvider(null));

describe('redact', () => {
  it('removes emails, phones, cards, links, handles, addresses and vendor ids', () => {
    const out = redact(
      'Mail jo.doe@gmail.com or call +1 (415) 555-0199. Card 4242 4242 4242 4242. See https://x.co/a and www.site.com, ' +
        'insta: @jo_doe, ping @someone. I live at 221 Baker Street apt 4. Ref pi_3Nabc12345XYZ and inq_ABC123456.',
    );
    for (const leak of ['jo.doe', '555', '4242', 'https', 'www.site', 'jo_doe', '@someone', 'Baker', 'pi_3N', 'inq_ABC']) {
      expect(out).not.toContain(leak);
    }
    expect(out).toContain('[email]');
    expect(out).toContain('[phone]');
    expect(out).toContain('[card]');
    expect(out).toContain('[link]');
    expect(out).toContain('[handle]');
    expect(out).toContain('[address]');
    expect(out).toContain('[id]');
  });

  it('keeps ISO dates, prices and ordinary words', () => {
    const s = 'Booked for 2026-12-13T10:00:00.000Z, price $150.00, 2 hours, cancel 48 hours before.';
    expect(redact(s)).toBe(s);
  });

  it('prices calls in micro-dollars', () => {
    expect(costMicros('claude-haiku-5-5', 1_000_000, 1_000_000)).toBe(600_000);
    expect(costMicros('claude-sonnet-5-5', 1000, 100)).toBe(3000);
  });
});

describe('assistant availability and limits', () => {
  const send = () => request(app).post('/api/v1/assistant/messages').set('Authorization', token('CLIENT')).send({ text: 'How do refunds work?' });

  it('answers 503 AI_UNAVAILABLE when no provider key is set', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    installAiProvider();
    expect(getAiProvider().name).toBe('none');
    const res = await send();
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('AI_UNAVAILABLE');
    const st = await request(app).get('/api/v1/assistant/status').set('Authorization', token('CLIENT'));
    expect(st.body.data).toEqual({ enabled: false, remainingToday: 20 });
  });

  it('answers 503 when the kill switch is off', async () => {
    const p = fakeProvider({ json: { text: 'x', confident: true } });
    setAiProvider(p);
    rules.AI_ENABLED = false;
    const res = await send();
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('AI_UNAVAILABLE');
    expect(p.calls).toHaveLength(0);
  });

  it('answers 503 when the month is over budget', async () => {
    const p = fakeProvider({ json: { text: 'x', confident: true } });
    setAiProvider(p);
    rules.AI_MONTHLY_BUDGET_CENTS = 100;
    db.aiLog.aggregate.mockResolvedValue({ _sum: { costMicros: 1_000_000 } });
    const res = await send();
    expect(res.status).toBe(503);
    expect(p.calls).toHaveLength(0);
  });

  it('answers 429 AI_LIMIT_REACHED after the daily messages', async () => {
    setAiProvider(fakeProvider({ json: { text: 'x', confident: true } }));
    rules.AI_ASSISTANT_DAILY_MESSAGES = 5;
    db.aiMessage.count.mockResolvedValue(5);
    const res = await send();
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('AI_LIMIT_REACHED');
  });

  it('replies, says it is an AI, redacts input, logs the call and suggests handoff when unsure', async () => {
    const p = fakeProvider({ json: { text: 'Refunds depend on timing.', confident: false } });
    setAiProvider(p);
    rules.CANCEL_FREE_WINDOW_HOURS = 72;
    const res = await request(app).post('/api/v1/assistant/messages').set('Authorization', token('CLIENT')).send({ text: 'Refund? my email is a.b@gmail.com' });
    expect(res.status).toBe(200);
    expect(res.body.data.conversationId).toBe(CONV);
    expect(res.body.data.reply.text).toMatch(/^I'm Makora's AI assistant\./);
    expect(res.body.data.suggestHandoff).toBe(true);
    expect(res.body.data.remainingToday).toBe(19);
    expect(p.calls[0].messages[0].content).not.toContain('a.b@gmail.com');
    expect(p.calls[0].system).toContain('72 hours');
    expect(p.calls[0].effort).toBe('low');
    const log = db.aiLog.create.mock.calls[0][0].data;
    expect(log).toMatchObject({ kind: 'assistant', userId: ME, inputTokens: 1000, outputTokens: 200 });
    expect(log.requestText).toContain('[email]');
  });

  it('falls back to a handoff reply when the model refuses', async () => {
    setAiProvider(fakeProvider({ text: '', stopReason: 'refusal' }));
    const res = await request(app).post('/api/v1/assistant/messages').set('Authorization', token('CLIENT')).send({ text: 'hello' });
    expect(res.status).toBe(200);
    expect(res.body.data.suggestHandoff).toBe(true);
  });

  it('only shows your own conversation', async () => {
    db.aiConversation.findUnique.mockResolvedValue({ id: CONV, userId: OTHER });
    const res = await request(app).get(`/api/v1/assistant/conversations/${CONV}`).set('Authorization', token('CLIENT'));
    expect(res.status).toBe(404);
  });
});

describe('handoff and support tickets', () => {
  it('handoff opens a ticket with the transcript first and sends the receipt, even with AI off', async () => {
    db.aiConversation.findUnique.mockResolvedValue({ id: CONV, userId: ME });
    db.aiMessage.findMany.mockResolvedValue([
      { role: 'USER', text: 'Can I cancel?', createdAt: new Date() },
      { role: 'ASSISTANT', text: "I'm Makora's AI assistant. Yes, up to 48 hours before.", createdAt: new Date() },
    ]);
    const res = await request(app).post('/api/v1/assistant/handoff').set('Authorization', token('CLIENT')).send({ conversationId: CONV, message: 'I need a person' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ id: 't1', status: 'OPEN', subject: 'I need a person' });
    const data = db.supportTicket.create.mock.calls[0][0].data;
    expect(data.source).toBe('ASSISTANT_HANDOFF');
    expect(data.messages.create[0].body).toContain('Chat with Makora');
    expect(data.messages.create[1].body).toBe('I need a person');
    expect(tell).toHaveBeenCalledWith(ME, 'support.received', { ticketId: 't1' }, expect.any(String), 'We got it and will reply within 1 business day.');
  });

  it('takes contact details in text for support: new ticket, reply and handoff, and counts no violation', async () => {
    const post = (path: string, body: object) => request(app).post(`/api/v1${path}`).set('Authorization', token('CLIENT')).send(body);
    const message = 'Can you email me the receipt? call me on 415 555 0199';
    expect((await post('/support/tickets', { subject: 'Email me', message })).status).toBe(201);
    expect(db.supportTicket.create.mock.calls[0][0].data.messages.create[0].body).toBe(message);
    expect((await post('/assistant/handoff', { message })).status).toBe(201);
    db.supportTicket.findUnique.mockResolvedValue({ id: 't1', userId: ME, messages: [] });
    db.supportMessage.create.mockResolvedValue({ id: 'sm1', from: 'USER', body: message, createdAt: new Date() });
    expect((await post('/support/tickets/t1/messages', { text: message })).status).toBe(201);
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.violation.create).not.toHaveBeenCalled();
  });

  it('creates a ticket and sends the receipt', async () => {
    const res = await request(app).post('/api/v1/support/tickets').set('Authorization', token('CLIENT')).send({ subject: 'Payout question', message: 'When do I get paid?' });
    expect(res.status).toBe(201);
    expect(tell).toHaveBeenCalledWith(ME, 'support.received', expect.anything(), expect.any(String), expect.any(String));
  });

  it("hides another user's ticket", async () => {
    db.supportTicket.findUnique.mockResolvedValue({ id: 't9', userId: OTHER, messages: [] });
    const res = await request(app).get('/api/v1/support/tickets/t9').set('Authorization', token('CLIENT'));
    expect(res.status).toBe(404);
    const res2 = await request(app).post('/api/v1/support/tickets/t9/messages').set('Authorization', token('CLIENT')).send({ text: 'hi' });
    expect(res2.status).toBe(404);
  });

  it('admin reply is audited, marks the ticket answered and notifies the user by push and email', async () => {
    db.supportTicket.findUnique.mockResolvedValue({ id: 't1', userId: ME, subject: 'Help' });
    db.supportMessage.create.mockResolvedValue({ id: 'sm1', from: 'SUPPORT', body: 'Here is how.', createdAt: new Date() });
    const res = await request(app).post('/api/v1/admin/tickets/t1/reply').set('Authorization', token('ADMIN')).send({ text: 'Here is how.' });
    expect(res.status).toBe(201);
    expect(db.supportTicket.update).toHaveBeenCalledWith({ where: { id: 't1' }, data: { status: 'ANSWERED' } });
    expect(db.auditLog.create).toHaveBeenCalled();
    expect(tell).toHaveBeenCalledWith(ME, 'support.reply', { ticketId: 't1' }, expect.any(String), 'Here is how.', { push: true, email: true });
  });
});

describe('admin AI tools', () => {
  it('a ticket draft writes an AiLog and returns its id', async () => {
    const p = fakeProvider({ text: 'Hi! Here is what happens next.' });
    setAiProvider(p);
    db.supportTicket.findUnique.mockResolvedValue({
      id: 't1', userId: ME, subject: 'Refund', bookingId: null,
      messages: [{ from: 'USER', body: 'Text me at 415-555-0199', createdAt: new Date() }],
    });
    const res = await request(app).post('/api/v1/admin/ai/tickets/t1/draft').set('Authorization', token('ADMIN'));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ draft: 'Hi! Here is what happens next.', aiLogId: 'log1' });
    expect(db.aiLog.create.mock.calls[0][0].data).toMatchObject({ kind: 'ticket_draft', actorId: 'a1', userId: ME });
    expect(p.calls[0].messages[0].content).not.toContain('555');
    expect(p.calls[0].effort).toBe('medium');
    expect(db.supportTicket.update).not.toHaveBeenCalled();
  });

  it('a failed urgency check never breaks report creation', async () => {
    setAiProvider(fakeProvider(new Error('boom')));
    db.booking.count.mockResolvedValue(1);
    db.report.create.mockResolvedValue({ id: 'r1', status: 'OPEN' });
    db.report.findUnique.mockResolvedValue({ id: 'r1', reason: 'HARASSMENT', details: null, reporterId: ME, reviewId: null, bookingId: null });
    const report = await ReportService.create(ME, { targetUserId: OTHER, reason: 'HARASSMENT' });
    expect(report).toMatchObject({ id: 'r1' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(db.report.update).not.toHaveBeenCalled();
  });

  it('the urgency label is saved when the AI answers', async () => {
    setAiProvider(fakeProvider({ json: { urgency: 'HIGH', reason: 'Threats mentioned.' } }));
    db.booking.count.mockResolvedValue(1);
    db.report.create.mockResolvedValue({ id: 'r2' });
    db.report.findUnique.mockResolvedValue({ id: 'r2', reason: 'SAFETY', details: 'threatened me', reporterId: ME, reviewId: null, bookingId: null });
    await ReportService.create(ME, { targetUserId: OTHER, reason: 'SAFETY' });
    await vi.waitFor(() => expect(db.report.update).toHaveBeenCalled());
    expect(db.report.update.mock.calls[0][0]).toEqual({ where: { id: 'r2' }, data: { aiUrgency: 'HIGH', aiUrgencyReason: 'Threats mentioned.' } });
  });

  it('AI logs and usage are ADMIN only', async () => {
    db.adminUser.findUnique.mockResolvedValue({ id: 'a2', role: 'SUPPORT', totpEnabledAt: new Date(1000) });
    expect((await request(app).get('/api/v1/admin/ai/logs').set('Authorization', token('ADMIN'))).status).toBe(403);
    expect((await request(app).get('/api/v1/admin/ai/usage').set('Authorization', token('ADMIN'))).status).toBe(403);

    db.adminUser.findUnique.mockResolvedValue({ id: 'a1', role: 'ADMIN', totpEnabledAt: new Date(1000) });
    (db.aiLog.findMany as Fn).mockResolvedValue([]);
    (db.aiLog.count as Fn).mockResolvedValue(0);
    const res = await request(app).get('/api/v1/admin/ai/logs?kind=assistant').set('Authorization', token('ADMIN'));
    expect(res.status).toBe(200);
    expect(db.aiLog.findMany.mock.calls[0][0].where).toEqual({ kind: 'assistant' });
    const usage = await request(app).get('/api/v1/admin/ai/usage').set('Authorization', token('ADMIN'));
    expect(usage.body.data).toEqual({ monthCostMicros: 0, monthBudgetCents: 5000, todayRequests: 0 });
  });
});
