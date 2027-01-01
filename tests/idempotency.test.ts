import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;
const h = vi.hoisted(() => ({ rows: [] as Row[] }));

vi.mock('../src/lib/prisma', () => {
  const find = (w: Row) => h.rows.find((r) => r.key === w.key_userId.key && r.userId === w.key_userId.userId) ?? null;
  return {
    prisma: {
      idempotencyKey: {
        findUnique: vi.fn(async ({ where }: Row) => (find(where) ? { ...find(where) } : null)),
        create: vi.fn(async ({ data }: Row) => {
          if (h.rows.some((r) => r.key === data.key && r.userId === data.userId)) throw Object.assign(new Error('dup'), { code: 'P2002' });
          const row = { id: `id-${h.rows.length + 1}`, createdAt: new Date(), ...data };
          h.rows.push(row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: Row) => Object.assign(h.rows.find((r) => r.id === where.id)!, data)),
        deleteMany: vi.fn(async ({ where }: Row) => {
          const before = h.rows.length;
          h.rows = h.rows.filter(
            (r) =>
              !(
                (where.id === undefined || r.id === where.id) &&
                (where.statusCode === undefined || r.statusCode === where.statusCode) &&
                (where.createdAt === undefined || r.createdAt < where.createdAt.lt)
              ),
          );
          return { count: before - h.rows.length };
        }),
      },
      businessRule: { findMany: vi.fn(async () => [{ key: 'IDEMPOTENCY_TTL_HOURS', value: 24 }]) },
    },
  };
});

import globalErrorHandler from '../src/middlewares/globalErrorhandler';
import { idempotency, purgeIdempotencyKeys, shouldStore } from '../src/middlewares/idempotency';
import { clearBusinessRuleCache } from '../src/lib/businessRules';

let calls = 0;
function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { id: String(req.header('x-user') ?? 'u1') } as any;
    next();
  });
  a.post('/pay', idempotency, async (req, res) => {
    calls++;
    if (req.body.slow) await new Promise((r) => setTimeout(r, 50));
    res.status(201).json({ success: true, data: { n: calls } });
  });
  a.post('/fail', idempotency, (_req, res) => {
    calls++;
    res.status(500).json({ success: false });
  });
  a.post('/other', idempotency, (_req, res) => {
    res.json({ ok: true });
  });
  a.use(globalErrorHandler);
  return a;
}

const flush = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  h.rows = [];
  calls = 0;
  clearBusinessRuleCache();
});

describe('idempotency middleware', () => {
  it('runs once and replays the saved response for the same key', async () => {
    const a = app();
    const first = await request(a).post('/pay').set('Idempotency-Key', 'key-00000001').send({});
    await flush();
    const second = await request(a).post('/pay').set('Idempotency-Key', 'key-00000001').send({});
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(calls).toBe(1);
  });

  it('a retry right after the answer is replayed, also when saving is slow', async () => {
    const a = app();
    const { prisma } = await import('../src/lib/prisma');
    vi.mocked(prisma.idempotencyKey.update).mockImplementationOnce((async ({ where, data }: Row) => {
      await new Promise((r) => setTimeout(r, 50));
      return Object.assign(h.rows.find((r) => r.id === where.id)!, data);
    }) as never);
    const send = () => request(a).post('/pay').set('Idempotency-Key', 'key-00000007').send({});
    const first = await send();
    const second = await send();
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(calls).toBe(1);
  });

  it('still answers when saving fails, and does not run the action again', async () => {
    const a = app();
    const { prisma } = await import('../src/lib/prisma');
    vi.mocked(prisma.idempotencyKey.update).mockRejectedValueOnce(new Error('db down'));
    const send = () => request(a).post('/pay').set('Idempotency-Key', 'key-00000008').send({});
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(409);
    expect(calls).toBe(1);
  });

  it('a parallel double tap gets 409 REQUEST_IN_PROGRESS', async () => {
    const a = app();
    const [x, y] = await Promise.all([
      request(a).post('/pay').set('Idempotency-Key', 'key-00000002').send({ slow: true }),
      request(a).post('/pay').set('Idempotency-Key', 'key-00000002').send({ slow: true }),
    ]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    expect([x.body.code, y.body.code]).toContain('REQUEST_IN_PROGRESS');
    expect(calls).toBe(1);
  });

  it('keys are per user, and requests without a key always run', async () => {
    const a = app();
    await request(a).post('/pay').set('Idempotency-Key', 'key-00000003').set('x-user', 'u1').send({});
    await flush();
    await request(a).post('/pay').set('Idempotency-Key', 'key-00000003').set('x-user', 'u2').send({});
    await request(a).post('/pay').send({});
    await request(a).post('/pay').send({});
    expect(calls).toBe(4);
  });

  it('server errors are not saved, so a retry runs again', async () => {
    const a = app();
    await request(a).post('/fail').set('Idempotency-Key', 'key-00000004').send({});
    await flush();
    await request(a).post('/fail').set('Idempotency-Key', 'key-00000004').send({});
    expect(calls).toBe(2);
    expect(h.rows).toHaveLength(0);
  });

  it('rejects a key reused for another path and a malformed key', async () => {
    const a = app();
    await request(a).post('/pay').set('Idempotency-Key', 'key-00000005').send({});
    await flush();
    const reused = await request(a).post('/other').set('Idempotency-Key', 'key-00000005').send({});
    expect(reused.status).toBe(422);
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const bad = await request(a).post('/pay').set('Idempotency-Key', 'x').send({});
    expect(bad.status).toBe(400);
  });

  it('an expired key runs again and purge drops old rows', async () => {
    const a = app();
    await request(a).post('/pay').set('Idempotency-Key', 'key-00000006').send({});
    await flush();
    h.rows[0].createdAt = new Date(Date.now() - 25 * 3_600_000);
    await request(a).post('/pay').set('Idempotency-Key', 'key-00000006').send({});
    expect(calls).toBe(2);
    await flush();
    h.rows.forEach((r) => (r.createdAt = new Date(Date.now() - 25 * 3_600_000)));
    expect(await purgeIdempotencyKeys()).toBe(1);
  });

  it('stores 2xx and plain 4xx, not auth, conflict or 5xx', () => {
    expect(shouldStore(200)).toBe(true);
    expect(shouldStore(400)).toBe(true);
    expect(shouldStore(401)).toBe(false);
    expect(shouldStore(409)).toBe(false);
    expect(shouldStore(500)).toBe(false);
  });
});
