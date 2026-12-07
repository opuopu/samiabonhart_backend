import dotenv from 'dotenv';
import path from 'path';

export const E2E_DB = 'makora_e2e';

/** The dev DATABASE_URL from .env with the database name swapped for makora_e2e. */
export function e2eDatabaseUrl(): string {
  const parsed = dotenv.config({ path: path.join(__dirname, '..', '..', '.env'), processEnv: {} }).parsed ?? {};
  const base = process.env.E2E_DATABASE_URL || parsed.DATABASE_URL || process.env.DATABASE_URL;
  if (!base) throw new Error('DATABASE_URL is not set in .env');
  const u = new URL(base);
  if (!process.env.E2E_DATABASE_URL) u.pathname = `/${E2E_DB}`;
  assertE2eUrl(u.toString());
  return u.toString();
}

/** Guard: never run destructive test setup against any database but makora_e2e. */
export function assertE2eUrl(url: string | undefined) {
  const name = url ? new URL(url).pathname.replace(/^\//, '') : '';
  if (name !== E2E_DB) throw new Error(`E2E tests only run against "${E2E_DB}", got "${name || 'nothing'}"`);
}

/** Same server, maintenance database (used only to create makora_e2e). */
export function adminUrl(url: string): string {
  const u = new URL(url);
  u.pathname = '/postgres';
  u.search = '';
  return u.toString();
}
