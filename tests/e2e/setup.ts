import { afterAll, beforeAll, vi } from 'vitest';
import { assertE2eUrl } from './db';
import { fakeStripe, outbox, pushes } from './fakes';

// Only external providers are replaced. Database, Express app, auth and services are real.
vi.mock('../../src/lib/email', async () => {
  const f = await import('./fakes');
  return {
    sendEmail: async (mail: { to: string; subject: string; text: string }) => {
      f.outbox.push({ to: mail.to, subject: mail.subject, text: mail.text });
      return true;
    },
  };
});

vi.mock('expo-server-sdk', async () => {
  const f = await import('./fakes');
  class Expo {
    static isExpoPushToken() {
      return true;
    }
    chunkPushNotifications<T>(m: T[]) {
      return [m];
    }
    async sendPushNotificationsAsync(chunk: unknown[]) {
      f.pushes.push(...chunk);
      return [];
    }
  }
  return { Expo, default: { Expo } };
});

vi.mock('../../src/modules/Verification/verification.persona', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/modules/Verification/verification.persona')>();
  const f = await import('./fakes');
  return { ...real, PersonaClient: f.fakePersona };
});

vi.mock('../../src/modules/Plus/plus.revenuecat', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/modules/Plus/plus.revenuecat')>();
  return { ...real, RevenueCatClient: { fetchSubscriber: async () => ({}) } };
});

assertE2eUrl(process.env.DATABASE_URL);

const KEEP = ['_prisma_migrations', 'spatial_ref_sys', 'business_rules'];

beforeAll(async () => {
  const { prisma } = await import('../../src/lib/prisma');
  const { BUSINESS_RULE_DEFAULTS } = await import('../../src/lib/businessRuleKeys');
  const { clearBusinessRuleCache } = await import('../../src/lib/businessRules');
  const { setPaymentProvider } = await import('../../src/modules/Payment/payment.provider');
  const { setModerationProvider } = await import('../../src/modules/Moderation/moderation.provider');

  // Every file starts from empty app tables and default rules.
  assertE2eUrl(process.env.DATABASE_URL);
  const rows = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
  const tables = rows.map((r) => r.tablename).filter((t) => !KEEP.includes(t));
  if (tables.length) await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`);
  for (const [key, { value, note }] of Object.entries(BUSINESS_RULE_DEFAULTS)) {
    await prisma.businessRule.upsert({ where: { key }, update: { value: value as never, note }, create: { key, value: value as never, note } });
  }
  // The people in these tests live outside the open sign-up areas.
  await prisma.businessRule.update({ where: { key: 'SIGNUP_AREA_LIMIT' }, data: { value: false } });
  clearBusinessRuleCache();

  fakeStripe.reset();
  outbox.length = 0;
  pushes.length = 0;
  setPaymentProvider(fakeStripe);
  setModerationProvider(null);
});

afterAll(async () => {
  const { prisma } = await import('../../src/lib/prisma');
  await prisma.$disconnect();
});
