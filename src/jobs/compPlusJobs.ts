import { dayNote, dayText } from '../lib/dateText';
import { prisma } from '../lib/prisma';
import { ruleNumber } from '../lib/ruleNumber';
import { tell } from '../lib/tell';
import { ACTIVE_SUB_STATUSES } from '../modules/Plus/plus.constant';
import { compReminderDays, MIN_REMINDER_DAYS } from '../modules/Plus/plus.reminder';

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 200;

/**
 * Free Plus (COMP) reminder COMP_PLUS_REMINDER_DAYS before it ends, later for a short grant (ADR-0013).
 * reminderAt is set with a guard, so each grant is reminded once even when instances overlap.
 */
export async function runCompPlusReminders(now: Date = new Date()): Promise<number> {
  const days = await ruleNumber('COMP_PLUS_REMINDER_DAYS');
  let sent = 0;
  let after = '';
  for (;;) {
    const rows = await nearEnd(now, Math.max(days, MIN_REMINDER_DAYS), after);
    for (const s of rows) if (await remind(s, days, now)) sent++;
    if (rows.length < BATCH) return sent;
    after = rows[rows.length - 1].id;
  }
}

const nearEnd = (now: Date, days: number, after: string) =>
  prisma.subscription.findMany({
    where: {
      id: { gt: after },
      store: 'COMP', status: 'ACTIVE', reminderAt: null, periodEnd: { gt: now, lte: new Date(now.getTime() + days * DAY_MS) },
      // Someone with a plan from the store loses nothing. If that plan ends first, the reminder is due then.
      user: { subscriptions: { none: { store: { not: 'COMP' }, status: { in: ACTIVE_SUB_STATUSES }, OR: [{ periodEnd: null }, { periodEnd: { gt: now } }] } } },
    },
    select: { id: true, userId: true, periodEnd: true, createdAt: true, updatedAt: true, reminderAt: true },
    orderBy: { id: 'asc' },
    take: BATCH,
  });

/** True when the reminder for this grant went out now. */
async function remind(s: Awaited<ReturnType<typeof nearEnd>>[number], ruleDays: number, now: Date): Promise<boolean> {
  const periodEnd = s.periodEnd as Date;
  if (periodEnd.getTime() - now.getTime() > compReminderDays(s, ruleDays) * DAY_MS) return false;
  // Another free plan that goes on longer: nothing ends yet.
  const longer = await prisma.subscription.findFirst({
    where: { userId: s.userId, id: { not: s.id }, store: 'COMP', status: { in: ACTIVE_SUB_STATUSES }, OR: [{ periodEnd: null }, { periodEnd: { gt: periodEnd } }] },
    select: { id: true },
  });
  if (longer) return false;
  const claimed = await prisma.subscription.updateMany({ where: { id: s.id, reminderAt: null }, data: { reminderAt: now } });
  if (claimed.count === 0) return false;
  const end = dayText(periodEnd);
  tell(s.userId, 'plus.comp_ending', { subscriptionId: s.id, periodEnd, ...dayNote(periodEnd, end) }, 'Your free Plus ends soon',
    `It ends on ${end}. Choose a plan in the app to keep your perks.`);
  return true;
}
