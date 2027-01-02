import { dayNote, dayText } from '../lib/dateText';
import { prisma } from '../lib/prisma';
import { ruleNumber } from '../lib/ruleNumber';
import { tell } from '../lib/tell';
import { ACTIVE_SUB_STATUSES } from '../modules/Plus/plus.constant';

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 200;

/**
 * Free Plus (COMP) reminder COMP_PLUS_REMINDER_DAYS before it ends (ADR-0013).
 * reminderAt is set with a guard, so each row is reminded once even when instances overlap.
 */
export async function runCompPlusReminders(now: Date = new Date()): Promise<number> {
  const days = await ruleNumber('COMP_PLUS_REMINDER_DAYS');
  const due = await prisma.subscription.findMany({
    where: {
      store: 'COMP', status: 'ACTIVE', reminderAt: null, periodEnd: { gt: now, lte: new Date(now.getTime() + days * DAY_MS) },
      // Someone with a plan from the store loses nothing. If that plan ends first, the reminder is due then.
      user: { subscriptions: { none: { store: { not: 'COMP' }, status: { in: ACTIVE_SUB_STATUSES }, OR: [{ periodEnd: null }, { periodEnd: { gt: now } }] } } },
    },
    select: { id: true, userId: true, periodEnd: true },
    take: BATCH,
  });
  let sent = 0;
  for (const s of due) {
    // Another free plan that goes on longer: nothing ends yet.
    const longer = await prisma.subscription.findFirst({
      where: { userId: s.userId, id: { not: s.id }, store: 'COMP', status: { in: ACTIVE_SUB_STATUSES }, OR: [{ periodEnd: null }, { periodEnd: { gt: s.periodEnd! } }] },
      select: { id: true },
    });
    if (longer) continue;
    const claimed = await prisma.subscription.updateMany({ where: { id: s.id, reminderAt: null }, data: { reminderAt: now } });
    if (claimed.count === 0) continue;
    const end = dayText(s.periodEnd!);
    tell(s.userId, 'plus.comp_ending', { subscriptionId: s.id, periodEnd: s.periodEnd, ...dayNote(s.periodEnd!, end) }, 'Your free Plus ends soon',
      `It ends on ${end}. Choose a plan in the app to keep your perks.`);
    sent++;
  }
  return sent;
}
