import { defineConfig } from 'vitest/config';
import { e2eDatabaseUrl } from './tests/e2e/db';

// Journey tests (PUB-04) against a real Postgres: database `makora_e2e` on the dev server.
// The dev database is never used: e2eDatabaseUrl() refuses any other name.
const DATABASE_URL = e2eDatabaseUrl();

const env = {
  DATABASE_URL,
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  BCRYPT_SALT_ROUND: '4',
  JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET || 'e2e-access-secret',
  JWT_ACCESS_EXPIRES_IN: '15m',
  JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || 'e2e-refresh-secret',
  JWT_REFRESH_EXPIRES_IN: '30d',
  PERSONA_WEBHOOK_SECRET: 'e2e-persona-secret',
  PERSONA_TEMPLATE_ID: 'itmpl_e2e',
  PERSONA_API_KEY: 'e2e',
  REVENUECAT_WEBHOOK_AUTH: 'Bearer e2e-revenuecat',
  // External services off: Stripe is a fake provider, no S3, no Rekognition, no Resend, no Sentry.
  STRIPE_SECRET_KEY: '',
  STRIPE_WEBHOOK_SECRET: '',
  STRIPE_CONNECT_WEBHOOK_SECRET: '',
  RESEND_API_KEY: '',
  EXPO_ACCESS_TOKEN: '',
  S3_BUCKET: '',
  // Only a URL prefix for media links; nothing is fetched.
  S3_PUBLIC_BASE_URL: 'https://media.example.test',
  AWS_REGION: '',
  SENTRY_DSN: '',
  // No AI calls from tests (photo and message screening stay off).
  ANTHROPIC_API_KEY: '',
};
Object.assign(process.env, env);

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/e2e/**/*.e2e.ts'],
    globalSetup: ['tests/e2e/globalSetup.ts'],
    setupFiles: ['tests/e2e/setup.ts'],
    env,
    // One database: files run one after another, each starts from empty tables.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
