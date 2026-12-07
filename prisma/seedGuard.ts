/** Rules for running the seed. Kept apart from seed.ts so they can be tested without a database. */

type Env = Record<string, string | undefined>;

/** The seed never runs against production unless SEED_ALLOW_PRODUCTION=true. */
export function seedAllowed(env: Env): boolean {
  return env.NODE_ENV !== 'production' || env.SEED_ALLOW_PRODUCTION === 'true';
}

export type TAdminSeed = { email: string; password: string } | { skip: string };

/** Admin login comes only from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD; there is no built-in default. */
export function adminSeedFromEnv(env: Env): TAdminSeed {
  const email = env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = env.SEED_ADMIN_PASSWORD ?? '';
  if (!email || !password) return { skip: 'SEED_ADMIN_EMAIL or SEED_ADMIN_PASSWORD not set' };
  if (password.length < 12) return { skip: 'SEED_ADMIN_PASSWORD must be at least 12 characters' };
  return { email, password };
}
