import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { disconnectUser } from '../../realtime/io';
import { withAudit } from './admin.audit';

// Temporary suspension (D6). Unlike a REMOVAL strike it can be undone.
// A suspended person cannot sign in or use a session, and a live creator profile is hidden.
// Bookings already made stay as they are; an admin settles them case by case.

const load = async (userId: string) => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, deletedAt: true, suspendedAt: true } });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  if (user.role === 'ADMIN') throw new AppError(httpStatus.BAD_REQUEST, 'Staff accounts are managed under Admin users.');
  if (user.deletedAt) throw new AppError(httpStatus.CONFLICT, 'This account was closed.');
  return user;
};

export const AdminSuspension = {
  async suspend(adminId: string, userId: string, reason: string) {
    if ((await load(userId)).suspendedAt) throw new AppError(httpStatus.CONFLICT, 'This account is already suspended.');
    const now = new Date();
    const out = await withAudit(adminId, 'USER_SUSPEND', `user:${userId}`, { reason }, async (tx) => {
      const user = await tx.user.update({
        where: { id: userId }, data: { suspendedAt: now, suspendedReason: reason },
        select: { id: true, suspendedAt: true, suspendedReason: true },
      });
      // Only a live profile is hidden, so restoring can safely put it back to APPROVED.
      await tx.creatorProfile.updateMany({ where: { userId, status: 'APPROVED' }, data: { status: 'SUSPENDED', online: false } });
      await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
      return user;
    });
    disconnectUser(userId);
    tell(userId, 'policy.suspended', {}, 'Your account is suspended', `You cannot use Makora for now. Reason: ${reason}`);
    return out;
  },

  async restore(adminId: string, userId: string) {
    if (!(await load(userId)).suspendedAt) throw new AppError(httpStatus.CONFLICT, 'This account is not suspended.');
    const out = await withAudit(adminId, 'USER_RESTORE', `user:${userId}`, undefined, async (tx) => {
      const user = await tx.user.update({
        where: { id: userId }, data: { suspendedAt: null, suspendedReason: null },
        select: { id: true, suspendedAt: true, suspendedReason: true },
      });
      await tx.creatorProfile.updateMany({ where: { userId, status: 'SUSPENDED' }, data: { status: 'APPROVED' } });
      return user;
    });
    tell(userId, 'policy.restored', {}, 'Your account is active again', 'You can sign in and use Makora again.');
    return out;
  },
};
