import { execSync } from 'child_process';
import path from 'path';
import { Client } from 'pg';
import { adminUrl, assertE2eUrl, E2E_DB } from './db';

/** Create makora_e2e if missing and apply migrations. Runs once per `npm run test:e2e`. */
export default async function setup() {
  const url = process.env.DATABASE_URL as string;
  assertE2eUrl(url);

  const admin = new Client({ connectionString: adminUrl(url) });
  await admin.connect();
  try {
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [E2E_DB]);
    if (found.rowCount === 0) await admin.query(`CREATE DATABASE "${E2E_DB}"`);
  } finally {
    await admin.end();
  }

  execSync('npx prisma migrate deploy', {
    cwd: path.join(__dirname, '..', '..'),
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
}
