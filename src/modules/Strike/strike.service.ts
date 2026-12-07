import { getBusinessRule } from '../../lib/businessRules';
import { prisma } from '../../lib/prisma';

export type Level = 'WARNING' | 'TRUSTED_LOSS' | 'REMOVAL';

/** Next step on the ladder given how many strikes the user already has. Stays on the last step. */
export function nextStrikeLevel(existing: number, ladder: Level[]): Level {
  return ladder[Math.min(existing, ladder.length - 1)];
}

/**
 * Add the next strike for a user and apply its effect.
 * WARNING: record only. TRUSTED_LOSS: drop Trusted badge. REMOVAL: suspend creator profile and soft-delete the account.
 */
export async function issueStrike(userId: string, reason: string, forceLevel?: Level) {
  const ladder = await getBusinessRule<Level[]>('STRIKE_LADDER');
  const existing = await prisma.strike.count({ where: { userId } });
  const level = forceLevel ?? nextStrikeLevel(existing, ladder);
  const strike = await prisma.strike.create({ data: { userId, level, reason } });
  await prisma.user.update({ where: { id: userId }, data: { violationCount: { increment: 1 } } });
  if (level === 'TRUSTED_LOSS' || level === 'REMOVAL') {
    await prisma.creatorProfile.updateMany({
      where: { userId },
      data: level === 'REMOVAL' ? { trusted: false, status: 'SUSPENDED' } : { trusted: false },
    });
  }
  if (level === 'REMOVAL') {
    await prisma.user.update({ where: { id: userId }, data: { deletedAt: new Date() } });
  }
  return strike;
}

export const StrikeService = {
  mine: (userId: string) => prisma.strike.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } }),
};
