import { prisma } from '../lib/prisma';
import { ruleNumber } from '../lib/ruleNumber';
import { tell } from '../lib/tell';

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 200;

/**
 * Free Plus (COMP) reminder COMP_PLUS_REMINDER_DAYS before it ends (ADR-0013).
 * reminderAt is set with a guard, so each row is reminded once even when instances overlap.
 */
export async function runCompPlusReminders(now: Date = new Date()): Promise<number> {
  const days = await ruleNumber('COMP_PLUS_REMINDER_DAYS');
  const due = await prisma.subscription.findMany({
    where: { store: 'COMP', status: 'ACTIVE', reminderAt: null, periodEnd: { gt: now, lte: new Date(now.getTime() + days * DAY_MS) } },
    select: { id: true, userId: true, periodEnd: true },
    take: BATCH,
  });
  let sent = 0;
  for (const s of due) {
    const claimed = await prisma.subscription.updateMany({ where: { id: s.id, reminderAt: null }, data: { reminderAt: now } });
    if (claimed.count === 0) continue;
    const end = s.periodEnd!.toISOString().slice(0, 10);
    tell(s.userId, 'plus.comp_ending', { subscriptionId: s.id, periodEnd: s.periodEnd }, 'Your free Makora Plus ends soon',
      `Your free Makora Plus ends on ${end}. Keep your perks by choosing a Plus plan in the app.`);
    sent++;
  }
  return sent;
}
