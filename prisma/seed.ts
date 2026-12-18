import { prisma } from '../src/lib/prisma';
import { BUSINESS_RULE_DEFAULTS } from '../src/lib/businessRuleKeys';
import bcrypt from 'bcryptjs';
import { readFileSync } from 'fs';
import path from 'path';
import { adminSeedFromEnv, seedAllowed } from './seedGuard';

const legalPages: { slug: string; title: string; version: string; body: string }[] = JSON.parse(
  readFileSync(path.join(__dirname, 'legalPages.json'), 'utf8'),
);

async function seedBusinessRules() {
  for (const [key, { value, note }] of Object.entries(BUSINESS_RULE_DEFAULTS)) {
    // Upsert without overwriting values an admin has already changed.
    await prisma.businessRule.upsert({
      where: { key },
      update: { note },
      create: { key, value: value as never, note },
    });
  }
  console.log(`BusinessRule: ${Object.keys(BUSINESS_RULE_DEFAULTS).length} keys ready`);
}

async function seedAdmin() {
  const admin = adminSeedFromEnv(process.env);
  if ('skip' in admin) {
    console.log(`Admin not seeded: ${admin.skip}.`);
    return;
  }
  const { email } = admin;
  const existing = await prisma.user.findUnique({ where: { email } });
  // An existing account keeps its password; the env password is only used on first create.
  const passwordHash = existing?.passwordHash ?? (await bcrypt.hash(admin.password, 12));
  // Admin API access needs an AdminUser row with the same email.
  await prisma.adminUser.upsert({ where: { email }, update: {}, create: { email, role: 'ADMIN', passwordHash } });
  if (existing) {
    // The seeded admin signs in with the env password; there is no email code to verify it.
    if (!existing.emailVerifiedAt) await prisma.user.update({ where: { id: existing.id }, data: { emailVerifiedAt: new Date() } });
    return;
  }
  // Another account may already use @admin (e.g. after SEED_ADMIN_EMAIL changed): pick a free handle.
  let handle = 'admin';
  for (let n = 2; await prisma.user.findUnique({ where: { handle } }); n++) handle = `admin${n}`;
  await prisma.user.create({
    data: {
      email,
      handle,
      displayName: 'Super Admin',
      passwordHash,
      role: 'ADMIN',
      emailVerifiedAt: new Date(),
      avatarUrl: 'https://i.ibb.co/4pDNDk1/avatar.png',
    },
  });
  console.log(`Admin created (${email}).`);
}

const CITIES = [
  { name: 'Miami', country: 'US', lat: 25.76, lng: -80.19 },
  { name: 'New York', country: 'US', lat: 40.71, lng: -74.01 },
  { name: 'Los Angeles', country: 'US', lat: 34.05, lng: -118.24 },
  { name: 'London', country: 'GB', lat: 51.51, lng: -0.13, currency: 'gbp', units: 'mi' },
  { name: 'Atlanta', country: 'US', lat: 33.75, lng: -84.39 },
];

async function seedCities() {
  for (const c of CITIES) {
    const found = await prisma.city.findFirst({ where: { name: c.name, country: c.country } });
    if (found) await prisma.city.update({ where: { id: found.id }, data: { lat: c.lat, lng: c.lng } });
    else await prisma.city.create({ data: c });
  }
  console.log(`Cities: ${CITIES.length} ready`);
}

async function seedLegalPages() {
  for (const p of legalPages) {
    // Create only; never overwrite text an admin has edited.
    await prisma.legalPage.upsert({
      where: { slug: p.slug },
      update: {},
      create: { ...p, publishedAt: new Date() },
    });
  }
  console.log(`LegalPage: ${legalPages.length} pages ready`);
}

async function main() {
  if (!seedAllowed(process.env)) {
    console.log('Seed skipped: NODE_ENV=production. Set SEED_ALLOW_PRODUCTION=true to run it on purpose.');
    return;
  }
  await seedCities();
  await seedBusinessRules();
  await seedAdmin();
  await seedLegalPages();
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
