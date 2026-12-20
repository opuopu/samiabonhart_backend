import bcrypt from 'bcryptjs';
import { adminSeedFromEnv, seedAllowed } from '../../prisma/seedGuard';
import { logger } from './logger';
import { prisma } from './prisma';

/** First admin account, from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD. An existing account keeps its password. */
export async function seedAdmin(): Promise<void> {
  const admin = adminSeedFromEnv(process.env);
  if ('skip' in admin) {
    logger.info({ reason: admin.skip }, 'admin not seeded');
    return;
  }
  const { email } = admin;
  const existing = await prisma.user.findUnique({ where: { email } });
  // An existing account keeps its password; the env password is only used on first create.
  const passwordHash = existing?.passwordHash ?? (await bcrypt.hash(admin.password, 12));
  // ADR-0021: the first admin owns the panel and sets up two-step login at the first login.
  // Admin API access needs an AdminUser row with the same email.
  await prisma.adminUser.upsert({ where: { email }, update: {}, create: { email, role: 'OWNER', passwordHash } });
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
  logger.info('admin created');
}

/** On server start: production needs SEED_ALLOW_PRODUCTION=true, the same rule as the seed script. */
export async function seedAdminOnStart(): Promise<void> {
  if (!seedAllowed(process.env)) {
    logger.info('admin seed skipped: SEED_ALLOW_PRODUCTION is not true');
    return;
  }
  await seedAdmin();
}
