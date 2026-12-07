import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import express from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import validateRequest from '../../middlewares/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { withAudit } from './admin.audit';

const role = z.enum(['ADMIN', 'SUPPORT']);
const createSchema = z.object({
  body: z.object({ email: z.string().email(), password: z.string().min(8).max(100), role, displayName: z.string().min(1).max(80).optional() }),
});
const updateSchema = z.object({
  body: z.object({ role: role.optional(), password: z.string().min(8).max(100).optional(), active: z.boolean().optional() }),
});

const publicRow = (a: { id: string; email: string; role: string; createdAt: Date }, deletedAt: Date | null) => ({
  id: a.id, email: a.email, role: a.role, createdAt: a.createdAt, active: !deletedAt,
});

export const AdminAccountService = {
  async list() {
    const admins = await prisma.adminUser.findMany({ orderBy: { createdAt: 'asc' } });
    const users = await prisma.user.findMany({ where: { email: { in: admins.map((a) => a.email) } }, select: { email: true, deletedAt: true } });
    const gone = new Map(users.map((u) => [u.email, u.deletedAt]));
    return admins.map((a) => publicRow(a, gone.get(a.email) ?? null));
  },

  async create(actorId: string, d: { email: string; password: string; role: 'ADMIN' | 'SUPPORT'; displayName?: string }) {
    const email = d.email.toLowerCase();
    if (await prisma.adminUser.findUnique({ where: { email } })) throw new AppError(httpStatus.CONFLICT, 'Admin already exists');
    const passwordHash = await bcrypt.hash(d.password, 12);
    const existingUser = await prisma.user.findUnique({ where: { email } });
    return withAudit(actorId, 'ADMIN_CREATE', `admin:${email}`, { role: d.role }, async (tx) => {
      if (existingUser) await tx.user.update({ where: { email }, data: { role: 'ADMIN', passwordHash, deletedAt: null } });
      else {
        await tx.user.create({
          data: { email, passwordHash, role: 'ADMIN', handle: `staff-${crypto.randomBytes(4).toString('hex')}`, displayName: d.displayName ?? 'Makora Team', emailVerifiedAt: new Date() },
        });
      }
      const row = await tx.adminUser.create({ data: { email, role: d.role, passwordHash } });
      return publicRow(row, null);
    });
  },

  async update(actorId: string, id: string, d: { role?: 'ADMIN' | 'SUPPORT'; password?: string; active?: boolean }) {
    const target = await prisma.adminUser.findUnique({ where: { id } });
    if (!target) throw new AppError(httpStatus.NOT_FOUND, 'Admin not found');
    if (id === actorId && (d.role === 'SUPPORT' || d.active === false)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'You cannot demote or disable yourself');
    }
    const passwordHash = d.password ? await bcrypt.hash(d.password, 12) : undefined;
    return withAudit(actorId, 'ADMIN_UPDATE', `admin:${target.email}`, { role: d.role, active: d.active, password: d.password ? 'changed' : undefined }, async (tx) => {
      const row = await tx.adminUser.update({ where: { id }, data: { ...(d.role ? { role: d.role } : {}), ...(passwordHash ? { passwordHash } : {}) } });
      const userData = { ...(passwordHash ? { passwordHash } : {}), ...(d.active === undefined ? {} : { deletedAt: d.active ? null : new Date() }) };
      if (Object.keys(userData).length) await tx.user.update({ where: { email: target.email }, data: userData });
      const user = await tx.user.findUnique({ where: { email: target.email }, select: { deletedAt: true } });
      return publicRow(row, user?.deletedAt ?? null);
    });
  },
};

const router = express.Router();
const ok = (res: express.Response, message: string, data: unknown, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });
router.get('/', catchAsync(async (_req, res) => ok(res, 'Admin users', await AdminAccountService.list())));
router.post('/', validateRequest(createSchema), catchAsync(async (req, res) => ok(res, 'Admin created', await AdminAccountService.create(res.locals.adminId, req.body), httpStatus.CREATED)));
router.patch('/:id', validateRequest(updateSchema), catchAsync(async (req, res) => ok(res, 'Admin updated', await AdminAccountService.update(res.locals.adminId, req.params.id, req.body))));
export const AdminAccountRoutes = router;
