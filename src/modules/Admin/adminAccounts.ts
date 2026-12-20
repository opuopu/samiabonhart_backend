import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import express from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import AppError, { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import validateRequest from '../../middlewares/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { twoFactorCleared } from '../Auth/auth.twoFactor';
import { withAudit } from './admin.audit';

type TRole = 'OWNER' | 'ADMIN' | 'SUPPORT' | 'DEVELOPER';
type Tx = Parameters<Parameters<typeof withAudit>[4]>[0];

const role = z.enum(['OWNER', 'ADMIN', 'SUPPORT', 'DEVELOPER']);
const createSchema = z.object({
  body: z.object({ email: z.string().email(), password: z.string().min(8).max(100), role, displayName: z.string().min(1).max(80).optional() }),
});
const updateSchema = z.object({
  body: z.object({ role: role.optional(), password: z.string().min(8).max(100).optional(), active: z.boolean().optional() }),
});

const publicRow = (a: { id: string; email: string; role: string; createdAt: Date; totpEnabledAt?: Date | null }, deletedAt: Date | null) => ({
  id: a.id, email: a.email, role: a.role, createdAt: a.createdAt, active: !deletedAt, twoFactorEnabled: !!a.totpEnabledAt,
});

const findAdmin = async (id: string) => {
  const target = await prisma.adminUser.findUnique({ where: { id } });
  if (!target || target.removedAt) throw new AppError(httpStatus.NOT_FOUND, 'Admin not found');
  return target;
};

/** Before an admin loses the role or the login. The lock makes two such changes at once wait for each other. */
const assertOwnerLeft = async (tx: Tx, id: string) => {
  await tx.$queryRaw`SELECT 1 AS "ok" FROM "admin_users" WHERE "role" = 'OWNER' ORDER BY "id" FOR UPDATE`;
  const owners = await tx.adminUser.findMany({ where: { role: 'OWNER', removedAt: null }, select: { id: true, email: true } });
  if (!owners.some((o) => o.id === id)) return;
  const others = owners.filter((o) => o.id !== id).map((o) => o.email);
  const active = await tx.user.count({ where: { email: { in: others }, deletedAt: null, suspendedAt: null } });
  if (!active) throw codedError(httpStatus.CONFLICT, 'This is the last active owner. Make someone else an owner first.', 'LAST_OWNER');
};

const endSessions = (tx: Tx, email: string) =>
  tx.refreshToken.updateMany({ where: { user: { email }, revokedAt: null }, data: { revokedAt: new Date() } });

/** Only an OWNER reaches these (requireOwnerRole on the mount). */
export const AdminAccountService = {
  async list() {
    const admins = await prisma.adminUser.findMany({ where: { removedAt: null }, orderBy: { createdAt: 'asc' } });
    const users = await prisma.user.findMany({ where: { email: { in: admins.map((a) => a.email) } }, select: { email: true, deletedAt: true } });
    const gone = new Map(users.map((u) => [u.email, u.deletedAt]));
    return admins.map((a) => publicRow(a, gone.get(a.email) ?? null));
  },

  async create(actorId: string, d: { email: string; password: string; role: TRole; displayName?: string }) {
    const email = d.email.toLowerCase();
    const known = await prisma.adminUser.findUnique({ where: { email } });
    if (known?.removedAt) throw new AppError(httpStatus.CONFLICT, 'This admin login was removed for good. Use another email.');
    if (known) throw new AppError(httpStatus.CONFLICT, 'Admin already exists');
    const passwordHash = await bcrypt.hash(d.password, 12);
    const existingUser = await prisma.user.findUnique({ where: { email } });
    return withAudit(actorId, 'ADMIN_CREATE', `admin:${email}`, { role: d.role }, async (tx) => {
      if (existingUser) {
        await tx.user.update({
          where: { email },
          data: { role: 'ADMIN', passwordHash, deletedAt: null, emailVerifiedAt: existingUser.emailVerifiedAt ?? new Date() },
        });
        // Sessions from before were opened without the second step.
        await endSessions(tx, email);
      } else {
        await tx.user.create({
          data: { email, passwordHash, role: 'ADMIN', handle: `staff-${crypto.randomBytes(4).toString('hex')}`, displayName: d.displayName ?? 'Makora Team', emailVerifiedAt: new Date() },
        });
      }
      const row = await tx.adminUser.create({ data: { email, role: d.role, passwordHash } });
      return publicRow(row, null);
    });
  },

  async update(actorId: string, id: string, d: { role?: TRole; password?: string; active?: boolean }) {
    const target = await findAdmin(id);
    if (id === actorId && ((d.role && d.role !== target.role) || d.active === false)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'You cannot demote or disable yourself');
    }
    const passwordHash = d.password ? await bcrypt.hash(d.password, 12) : undefined;
    return withAudit(actorId, 'ADMIN_UPDATE', `admin:${target.email}`, { role: d.role, active: d.active, password: d.password ? 'changed' : undefined }, async (tx) => {
      if ((d.role && d.role !== 'OWNER') || d.active === false) await assertOwnerLeft(tx, id);
      const row = await tx.adminUser.update({ where: { id }, data: { ...(d.role ? { role: d.role } : {}), ...(passwordHash ? { passwordHash } : {}) } });
      const userData = { ...(passwordHash ? { passwordHash } : {}), ...(d.active === undefined ? {} : { deletedAt: d.active ? null : new Date() }) };
      if (Object.keys(userData).length) await tx.user.update({ where: { email: target.email }, data: userData });
      if (passwordHash || d.active === false) await endSessions(tx, target.email);
      const user = await tx.user.findUnique({ where: { email: target.email }, select: { deletedAt: true } });
      return publicRow(row, user?.deletedAt ?? null);
    });
  },

  /** The login is gone for good. The row stays, because audit log entries point at it. */
  async remove(actorId: string, id: string) {
    const target = await findAdmin(id);
    if (id === actorId) throw new AppError(httpStatus.BAD_REQUEST, 'You cannot remove yourself');
    return withAudit(actorId, 'ADMIN_REMOVE', `admin:${target.email}`, { role: target.role }, async (tx) => {
      await assertOwnerLeft(tx, id);
      const now = new Date();
      await tx.adminUser.update({ where: { id }, data: { ...twoFactorCleared, removedAt: now } });
      await tx.user.updateMany({ where: { email: target.email, deletedAt: null }, data: { deletedAt: now } });
      await endSessions(tx, target.email);
      return { id };
    });
  },

  /** For a lost phone: the next login sets two-step verification up again. */
  async resetTwoFactor(actorId: string, id: string) {
    const target = await findAdmin(id);
    return withAudit(actorId, 'ADMIN_2FA_RESET', `admin:${target.email}`, undefined, async (tx) => {
      await tx.adminUser.update({ where: { id }, data: twoFactorCleared });
      await endSessions(tx, target.email);
      return { id, twoFactorEnabled: false };
    });
  },
};

const router = express.Router();
const ok = (res: express.Response, message: string, data: unknown, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });
router.get('/', catchAsync(async (_req, res) => ok(res, 'Admin users', await AdminAccountService.list())));
router.post('/', validateRequest(createSchema), catchAsync(async (req, res) => ok(res, 'Admin created', await AdminAccountService.create(res.locals.adminId, req.body), httpStatus.CREATED)));
router.patch('/:id', validateRequest(updateSchema), catchAsync(async (req, res) => ok(res, 'Admin updated', await AdminAccountService.update(res.locals.adminId, req.params.id, req.body))));
router.delete('/:id', catchAsync(async (req, res) => ok(res, 'Admin removed', await AdminAccountService.remove(res.locals.adminId, req.params.id))));
router.post('/:id/reset-2fa', catchAsync(async (req, res) => ok(res, 'Two-step verification reset', await AdminAccountService.resetTwoFactor(res.locals.adminId, req.params.id))));
export const AdminAccountRoutes = router;
