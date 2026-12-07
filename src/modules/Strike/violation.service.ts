import { getBusinessRule } from '../../lib/businessRules';
import { ContactReason } from '../../lib/contactBlocker';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { issueStrike } from './strike.service';

export type ViolationSource = 'CHAT' | 'BIO' | 'NOTE' | 'NAME' | 'REVIEW_REPLY';

/** True when this violation count should add an automatic strike (every `perWarning` violations). */
export function crossesStrikeLine(count: number, perWarning: number): boolean {
  return perWarning > 0 && count > 0 && count % perWarning === 0;
}

/**
 * SAFE-03 / R8: record one contact-blocker hit. Every VIOLATIONS_PER_WARNING hits adds the next
 * strike on the ladder and sends a safety push. Never throws: the caller's own error still wins.
 */
export async function recordViolation(userId: string, source: ViolationSource, reasons: ContactReason[] | string = []) {
  try {
    const reason = Array.isArray(reasons) ? reasons.join(',') || 'contact' : reasons;
    const user = await prisma.user.update({
      where: { id: userId },
      data: { violationCount: { increment: 1 } },
      select: { violationCount: true },
    });
    await prisma.violation.create({ data: { userId, source, reason } });
    const perWarning = Number(await getBusinessRule<number>('VIOLATIONS_PER_WARNING'));
    if (!user || !crossesStrikeLine(user.violationCount, perWarning)) return { strike: null };

    // issueStrike sends the push (policy.warning, cannot be muted).
    const strike = await issueStrike(userId, 'Repeated attempts to share contact details or pay outside Makora');
    return { strike };
  } catch (err) {
    logger.warn({ err, userId, source }, 'recording violation failed');
    return { strike: null };
  }
}
