import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
});

const h = vi.hoisted(() => {
  const db: Record<string, any> = {
    user: { findUnique: vi.fn() },
    analyticsEvent: { create: vi.fn() },
  };
  return { db };
});
vi.mock('../src/lib/prisma', () => ({ prisma: h.db }));

import app from '../src/app';
import { LOCKED_TAP_LIMIT } from '../src/modules/Analytics/analytics.constant';

const URL = '/api/v1/analytics/locked-tap';
const tokenFor = (id: string, role = 'CLIENT') => `Bearer ${jwt.sign({ id, email: `${id}@x.test`, role }, 'test-secret')}`;
const tap = (id: string, body?: object) => {
  const r = request(app).post(URL).set('Authorization', tokenFor(id));
  return body ? r.send(body) : r;
};

beforeEach(() => {
  vi.clearAllMocks();
  h.db.user.findUnique.mockImplementation(async ({ where }: any) => ({ id: where.id, email: `${where.id}@x.test`, role: 'CLIENT', deletedAt: null }));
  h.db.analyticsEvent.create.mockResolvedValue({});
});

describe('POST /analytics/locked-tap', () => {
  it('needs a signed-in user', async () => {
    await request(app).post(URL).send({ source: 'map' }).expect(401);
    expect(h.db.analyticsEvent.create).not.toHaveBeenCalled();
  });

  it('stores one LOCKED_TAP row with the user and source only (no location)', async () => {
    const r = await tap('u1', { source: 'map' }).expect(201);
    expect(r.body.data).toEqual({ recorded: true });
    expect(h.db.analyticsEvent.create).toHaveBeenCalledWith({ data: { userId: 'u1', kind: 'LOCKED_TAP', meta: { source: 'map' } } });
  });

  it('works with no body and rejects unknown sources or extra fields', async () => {
    await tap('u2').expect(201);
    expect(h.db.analyticsEvent.create).toHaveBeenCalledWith({ data: { userId: 'u2', kind: 'LOCKED_TAP', meta: undefined } });
    await tap('u2', { source: 'feed' }).expect(400);
    await tap('u2', { source: 'list', lat: 1 }).expect(400);
  });

  it('rate-limits per user', async () => {
    for (let i = 0; i < LOCKED_TAP_LIMIT.limit; i++) await tap('busy', { source: 'list' }).expect(201);
    const r = await tap('busy', { source: 'list' }).expect(429);
    expect(r.body.code).toBe('RATE_LIMITED');
    await tap('other', { source: 'list' }).expect(201);
  });
});
