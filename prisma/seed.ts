import { prisma } from '../src/lib/prisma';
import { BUSINESS_RULE_DEFAULTS } from '../src/lib/businessRuleKeys';
import bcrypt from 'bcryptjs';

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
  const email = 'admin@gmail.com';
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) return;
  const passwordHash = await bcrypt.hash('password123', 12);
  await prisma.user.create({
    data: {
      email,
      handle: 'admin',
      displayName: 'Super Admin',
      passwordHash,
      role: 'ADMIN',
      avatarUrl: 'https://i.ibb.co/4pDNDk1/avatar.png',
    },
  });
  console.log('Dev admin created (admin@gmail.com). Change this password outside local dev.');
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

async function main() {
  await seedCities();
  await seedBusinessRules();
  await seedAdmin();
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
