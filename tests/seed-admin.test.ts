import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
  adminUser: { upsert: vi.fn() },
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));

import { seedAdminOnStart } from '../src/lib/seedAdmin';

describe('seedAdminOnStart', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SEED_ADMIN_EMAIL', 'Boss@Example.test');
    vi.stubEnv('SEED_ADMIN_PASSWORD', 'a-long-test-password');
    db.user.findUnique.mockResolvedValue(null);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('does nothing in production without the explicit switch', async () => {
    vi.stubEnv('SEED_ALLOW_PRODUCTION', '');
    await seedAdminOnStart();
    expect(db.adminUser.upsert).not.toHaveBeenCalled();
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it('creates the admin once the switch is on, with a hashed password', async () => {
    vi.stubEnv('SEED_ALLOW_PRODUCTION', 'true');
    await seedAdminOnStart();
    const { data } = db.user.create.mock.calls[0][0];
    expect(data).toMatchObject({ email: 'boss@example.test', role: 'ADMIN' });
    expect(db.adminUser.upsert.mock.calls[0][0].create.role).toBe('OWNER');
    expect(data.passwordHash).not.toContain('a-long-test-password');
  });

  it('never changes the password of an existing account', async () => {
    vi.stubEnv('SEED_ALLOW_PRODUCTION', 'true');
    db.user.findUnique.mockResolvedValue({ id: 'u1', passwordHash: 'old', emailVerifiedAt: new Date() });
    await seedAdminOnStart();
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.user.update).not.toHaveBeenCalled();
  });
});
