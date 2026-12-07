import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import auth from '../../middlewares/auth';
import catchAsync from '../../utils/catchAsync';
import { USER_ROLE } from '../User/user.utils';

/** ADMIN role only, plus a matching AdminUser row (AuditLog.adminId points at it). */
const resolveAdmin = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const admin = await prisma.adminUser.findUnique({ where: { email: req.user.email } });
  if (!admin) throw new AppError(httpStatus.FORBIDDEN, 'No admin account for this user');
  res.locals.adminId = admin.id;
  res.locals.adminRole = admin.role;
  next();
});

export const adminOnly = [auth(USER_ROLE.admin), resolveAdmin];

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Run a write and its AuditLog row in one transaction. */
export async function withAudit<T>(
  adminId: string,
  action: string,
  target: string,
  meta: Record<string, unknown> | undefined,
  op: (tx: Tx) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    const result = await op(tx);
    await tx.auditLog.create({ data: { adminId, action, target, meta: meta as object | undefined } });
    return result;
  });
}

/** Money actions, strikes, removals, rules, promos, cities, CMS and admin users: ADMIN only. SUPPORT gets 403. */
export const requireAdminRole = (req: Request, res: Response, next: NextFunction) => {
  if (res.locals.adminRole !== 'ADMIN') {
    return next(new AppError(httpStatus.FORBIDDEN, 'Only an admin can do this.'));
  }
  next();
};

/** Marking a report ACTIONED or adding a strike is ADMIN only; SUPPORT may review or dismiss. */
export const requireAdminForReportAction = (req: Request, res: Response, next: NextFunction) => {
  const needsAdmin = req.body?.status === 'ACTIONED' || req.body?.strikeReason != null;
  return needsAdmin ? requireAdminRole(req, res, next) : next();
};
