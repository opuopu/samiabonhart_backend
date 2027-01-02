import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import { AdminRole } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import auth from '../../middlewares/auth';
import catchAsync from '../../utils/catchAsync';
import { USER_ROLE } from '../User/user.utils';

/**
 * ADMIN role only, plus a matching AdminUser row (AuditLog.adminId points at it) that still has a login with
 * two-step verification on. DEVELOPER only reads: every write is refused here, so no sub-router can forget it.
 */
const resolveAdmin = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const admin = await prisma.adminUser.findUnique({ where: { email: req.user.email } });
  if (!admin) throw new AppError(httpStatus.FORBIDDEN, 'No admin account for this user');
  if (admin.removedAt) throw new AppError(httpStatus.FORBIDDEN, 'This admin login was removed.');
  if (!admin.totpEnabledAt) throw new AppError(httpStatus.FORBIDDEN, 'Set up two-step verification first.');
  if (admin.role === 'DEVELOPER' && req.method !== 'GET' && req.method !== 'HEAD') {
    throw new AppError(httpStatus.FORBIDDEN, 'Developer accounts can only read.');
  }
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

/**
 * Admin cancel with refunds. Stripe runs outside a transaction, so the audit row follows the result.
 * A refund that fails part way is logged too: by then the event is cancelled and some people may have their money back.
 */
export async function auditCancel<T extends Record<string, unknown>>(adminId: string, action: string, target: string, run: () => Promise<T>, reason?: string): Promise<T> {
  const why = reason ? { reason } : {};
  let out: T;
  try {
    out = await run();
  } catch (err) {
    const status = err instanceof AppError ? err.statusCode : httpStatus.INTERNAL_SERVER_ERROR;
    // 400 and 404 are refused before anything changes.
    if (status !== httpStatus.BAD_REQUEST && status !== httpStatus.NOT_FOUND) {
      const error = err instanceof AppError ? err.message : 'Unexpected error';
      await withAudit(adminId, action, target, { failed: true, status, error, ...why }, async () => undefined)
        .catch((auditErr) => logger.error({ err: auditErr, action, target }, 'audit entry for failed cancel not written'));
    }
    throw err;
  }
  return withAudit(adminId, action, target, { ...out, ...why }, async () => out);
}

/** The same people as requireAdminRole below. Only they get the full files of a delivery. */
export const mayDecideDisputes = (res: Response): boolean => ['OWNER', 'ADMIN'].includes(res.locals.adminRole);

const requireRole = (message: string, ...roles: AdminRole[]) => (_req: Request, res: Response, next: NextFunction) => {
  if (!roles.includes(res.locals.adminRole)) return next(new AppError(httpStatus.FORBIDDEN, message));
  next();
};

/** Money actions, strikes, removals, rules, promos, cities and CMS: ADMIN and OWNER. SUPPORT and DEVELOPER get 403. */
export const requireAdminRole = requireRole('Only an admin can do this.', 'OWNER', 'ADMIN');

/** Admin accounts: OWNER only. */
export const requireOwnerRole = requireRole('Only an owner can do this.', 'OWNER');

/** Audit log and business rules: DEVELOPER may read them too. Use on GET routes. */
export const requireTechnicalRead = requireRole('Only an admin can see this.', 'OWNER', 'ADMIN', 'DEVELOPER');

/** The plain user routes must not make someone staff. */
export const refuseStaffRole = (req: Request, _res: Response, next: NextFunction) =>
  next(req.body?.role === USER_ROLE.admin ? new AppError(httpStatus.BAD_REQUEST, 'Staff accounts are managed under Admin users.') : undefined);

/** For writes on a user's /:id: staff logins change only under /admin/admins, so nobody works around the OWNER rules. */
export const refuseStaffTarget = catchAsync(async (req: Request, _res: Response, next: NextFunction) => {
  const target = await prisma.user.findUnique({ where: { id: req.params.id }, select: { role: true } });
  if (target?.role === USER_ROLE.admin) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Staff accounts are managed under Admin users.');
  }
  next();
});

/** Marking a report ACTIONED or adding a strike is ADMIN only; SUPPORT may review or dismiss. */
export const requireAdminForReportAction = (req: Request, res: Response, next: NextFunction) => {
  const needsAdmin = req.body?.status === 'ACTIONED' || req.body?.strikeReason != null;
  return needsAdmin ? requireAdminRole(req, res, next) : next();
};
