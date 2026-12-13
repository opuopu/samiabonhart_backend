import { prisma } from '../lib/prisma';
import { ruleNumber } from '../lib/ruleNumber';
import { tell } from '../lib/tell';

const HOUR_MS = 60 * 60 * 1000;
const BATCH = 200;

/**
 * Store trial ending reminder PLUS_TRIAL_REMINDER_HOURS before periodEnd (ADR-0016). Free Plus (COMP) is
 * reminded by compPlusJobs. reminderAt is claimed with a guard, so each trial is reminded once.
 */
export async function runPlusTrialReminders(now: Date = new Date()): Promise<number> {
  const hours = await ruleNumber('PLUS_TRIAL_REMINDER_HOURS');
  const due = await prisma.subscription.findMany({
    where: {
      status: 'TRIAL', store: { not: 'COMP' }, reminderAt: null,
      periodEnd: { gt: now, lte: new Date(now.getTime() + hours * HOUR_MS) },
    },
    select: { id: true, userId: true, periodEnd: true },
    take: BATCH,
  });
  let sent = 0;
  for (const s of due) {
    const claimed = await prisma.subscription.updateMany({ where: { id: s.id, reminderAt: null }, data: { reminderAt: now } });
    if (claimed.count === 0) continue;
    tell(s.userId, 'plus.trial_ending', { subscriptionId: s.id, periodEnd: s.periodEnd }, 'Your Makora Plus trial ends tomorrow',
      'Your Makora Plus trial ends tomorrow. Your plan starts after that unless you cancel it in your app store settings.');
    sent++;
  }
  return sent;
}
