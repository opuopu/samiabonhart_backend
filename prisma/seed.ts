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

async function main() {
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
