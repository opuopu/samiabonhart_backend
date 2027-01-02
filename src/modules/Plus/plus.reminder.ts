import type { Subscription } from '../../../generated/prisma/client';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The notice never comes later than this many days before the end. */
export const MIN_REMINDER_DAYS = 3;

type TGrant = Pick<Subscription, 'createdAt' | 'updatedAt' | 'reminderAt' | 'periodEnd'>;

/** Staff can give free Plus again on the same row. Until the reminder is sent, its last change is that grant. */
const grantedAt = (g: TGrant) => (g.reminderAt ? g.createdAt : new Date(Math.max(g.createdAt.getTime(), g.updatedAt.getTime())));

/** Days before the end of this free Plus that the reminder goes out: COMP_PLUS_REMINDER_DAYS, but at most a tenth of the grant (ADR-0013). */
export function compReminderDays(g: TGrant, ruleDays: number): number {
  if (!g.periodEnd) return ruleDays;
  const length = Math.round((g.periodEnd.getTime() - grantedAt(g).getTime()) / DAY_MS);
  return Math.max(MIN_REMINDER_DAYS, Math.min(ruleDays, Math.floor(length / 10)));
}
