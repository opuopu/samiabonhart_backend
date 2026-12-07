import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/prisma', async () => ({ prisma: (await import('./helpers/fakePrisma')).fakePrisma }));
vi.mock('../src/lib/businessRules', () => ({
  getBusinessRule: vi.fn(async (k: string) =>
    ({ MIN_APP_VERSION_IOS: '1.2.0', MIN_APP_VERSION_ANDROID: '1.3.1' } as Record<string, string>)[k]),
}));

import app from '../src/app';

describe('GET /api/v1/app/version', () => {
  it('returns the minimum versions without auth', async () => {
    const res = await request(app).get('/api/v1/app/version');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ ios: '1.2.0', android: '1.3.1' });
  });
});
