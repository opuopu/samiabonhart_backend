import { getBusinessRule } from '../../lib/businessRules';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';

export type Level = 'WARNING' | 'TRUSTED_LOSS' | 'REMOVAL';

/** Next step on the ladder given how many strikes the user already has. Stays on the last step. */
export function nextStrikeLevel(existing: number, ladder: Level[]): Level {
  return ladder[Math.min(existing, ladder.length - 1)];
}

/**
 * Add the next strike for a user and apply its effect.
 * WARNING: record only. TRUSTED_LOSS: drop Trusted badge and meetup access (meetupAccess.ts). REMOVAL: suspend creator profile and soft-delete the account.
 */
export async function issueStrike(userId: string, reason: string, forceLevel?: Level) {
  const ladder = await getBusinessRule<Level[]>('STRIKE_LADDER');
  const existing = await prisma.strike.count({ where: { userId, liftedAt: null } });
  let level = forceLevel ?? nextStrikeLevel(existing, ladder);
  if (level === 'REMOVAL') {
    // Staff logins are removed only by an owner (ADR-0021), never by a strike.
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (user?.role === 'ADMIN') level = 'WARNING';
  }
  const strike = await prisma.strike.create({ data: { userId, level, reason } });
  if (level === 'TRUSTED_LOSS' || level === 'REMOVAL') {
    await prisma.creatorProfile.updateMany({
      where: { userId },
      data: level === 'REMOVAL' ? { trusted: false, status: 'SUSPENDED' } : { trusted: false },
    });
  }
  if (level === 'REMOVAL') {
    await prisma.user.update({ where: { id: userId }, data: { deletedAt: new Date() } });
  }
  const text: Record<Level, string> = {
    WARNING: 'You received a warning for breaking the community rules. More strikes can limit your account.',
    TRUSTED_LOSS: 'You lost your Trusted badge and meetup access after repeated rule breaks.',
    REMOVAL: 'Your account was removed after repeated rule breaks.',
  };
  tell(userId, 'policy.warning', { strikeId: strike.id, level }, level === 'REMOVAL' ? 'Account removed' : 'Policy warning', `${text[level]} Reason: ${reason}`);
  return strike;
}

/** Account standing for the strike screen (clients and creators). */
async function summary(userId: string) {
  const [strikes, user, perWarningRaw] = await Promise.all([
    prisma.strike.findMany({ where: { userId, liftedAt: null }, orderBy: { createdAt: 'desc' } }),
    prisma.user.findUnique({ where: { id: userId }, select: { violationCount: true } }),
    getBusinessRule<number>('VIOLATIONS_PER_WARNING'),
  ]);
  const perWarning = Number(perWarningRaw);
  const violationCount = user?.violationCount ?? 0;
  const since = perWarning > 0 ? violationCount % perWarning : 0;
  return {
    strikeCount: strikes.length,
    level: (strikes[0]?.level ?? null) as Level | null,
    violationCount,
    violationsPerWarning: perWarning,
    violationsUntilNextStrike: perWarning > 0 ? perWarning - since : 0,
    strikes,
  };
}

export const StrikeService = {
  /** A lifted strike is gone for the person it was for. */
  mine: (userId: string) => prisma.strike.findMany({ where: { userId, liftedAt: null }, orderBy: { createdAt: 'desc' } }),
  summary,
};
