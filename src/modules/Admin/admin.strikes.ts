import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { withAudit } from './admin.audit';

/**
 * Take back a strike: it no longer counts on the ladder, and meetup access returns when no other strike takes it. The
 * Trusted badge follows with the nightly check. A removal closed the account, so it cannot be undone here.
 */
export async function liftStrike(adminId: string, id: string, reason?: string) {
  const strike = await prisma.strike.findUnique({ where: { id } });
  if (!strike) throw new AppError(httpStatus.NOT_FOUND, 'Strike not found');
  if (strike.level === 'REMOVAL') throw new AppError(httpStatus.CONFLICT, 'This strike removed the account and cannot be lifted.');
  const out = await withAudit(adminId, 'STRIKE_LIFTED', `user:${strike.userId}`, { strikeId: id, level: strike.level, ...(reason ? { reason } : {}) }, async (tx) => {
    const liftedAt = new Date();
    if ((await tx.strike.updateMany({ where: { id, liftedAt: null }, data: { liftedAt } })).count === 0) {
      throw new AppError(httpStatus.CONFLICT, 'This strike was already lifted.');
    }
    return { ...strike, liftedAt };
  });
  tell(strike.userId, 'policy.strike_lifted', { strikeId: id }, 'A strike was lifted', 'Makora took back a strike on your account. It no longer counts.');
  return out;
}
