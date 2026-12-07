import { describe, expect, it } from 'vitest';
import { adminSeedFromEnv, seedAllowed } from '../prisma/seedGuard';

describe('seed guard', () => {
  it('skips in production unless explicitly allowed', () => {
    expect(seedAllowed({ NODE_ENV: 'development' })).toBe(true);
    expect(seedAllowed({})).toBe(true);
    expect(seedAllowed({ NODE_ENV: 'production' })).toBe(false);
    expect(seedAllowed({ NODE_ENV: 'production', SEED_ALLOW_PRODUCTION: '1' })).toBe(false);
    expect(seedAllowed({ NODE_ENV: 'production', SEED_ALLOW_PRODUCTION: 'true' })).toBe(true);
  });

  it('admin login only from env, no default password', () => {
    expect(adminSeedFromEnv({})).toHaveProperty('skip');
    expect(adminSeedFromEnv({ SEED_ADMIN_EMAIL: 'a@b.co' })).toHaveProperty('skip');
    expect(adminSeedFromEnv({ SEED_ADMIN_PASSWORD: 'long-enough-pass' })).toHaveProperty('skip');
    expect(adminSeedFromEnv({ SEED_ADMIN_EMAIL: 'a@b.co', SEED_ADMIN_PASSWORD: 'short' })).toHaveProperty('skip');
    expect(adminSeedFromEnv({ SEED_ADMIN_EMAIL: ' Boss@Makora.app ', SEED_ADMIN_PASSWORD: 'long-enough-pass' }))
      .toEqual({ email: 'boss@makora.app', password: 'long-enough-pass' });
  });
});
