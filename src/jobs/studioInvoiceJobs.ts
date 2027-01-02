import { logger } from '../lib/logger';
import { isStudio } from '../lib/plus';
import { prisma } from '../lib/prisma';
import { tell } from '../lib/tell';
import { studioOn } from '../modules/Studio/studio.access';
import { addDays, DAY_MS, fromDateOnly, localDay, toDateOnly } from '../modules/Studio/studio.time';
import { usd } from '../modules/Studio/studioInvoice.money';
import { balanceOf, overdueDays, remindOnce, waitingWhere } from '../modules/Studio/studioInvoice.service';
import { OVERPAID_NOTE, refundOverpaid, syncStudioPayment } from '../modules/Studio/studioPayment.service';

const BATCH = 200;
/** Reminders go out from this hour where the creator lives, not in the middle of the night. */
const FIRST_HOUR = 9;
/** Largest gap between a due date and its reminder (the settings allow -30 to 60). */
const WINDOW_DAYS = 62;

const localHour = (at: Date, timeZone: string) => Number(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(at));

const INCLUDE = { client: true, lines: true, payments: true, reminders: true, files: true, creator: { include: { user: true, studio: true } } } as const;

/** Walk over all matching invoices in batches, by id, so a long list is never cut off. */
async function eachInvoice<T extends { id: string }>(load: (after: string | undefined) => Promise<T[]>, run: (row: T) => Promise<boolean>): Promise<number> {
  let n = 0;
  let after: string | undefined;
  for (;;) {
    const rows = await load(after);
    for (const row of rows) {
      try {
        if (await run(row)) n++;
      } catch (err) {
        logger.warn({ err, invoiceId: row.id }, 'Studio invoice job step failed');
      }
    }
    if (rows.length < BATCH) return n;
    after = rows[rows.length - 1].id;
  }
}

/**
 * Which reminder is due today, or null. A day missed by an outage is caught up the day after, older ones
 * are left out. A reminder for the day the invoice was sent, or before, makes no sense.
 */
export function reminderDue(i: { dueDate: string; sentDay: string; days: number[]; sent: string[] }, today: string): number | null {
  const ready = i.days.filter((d) => {
    const at = addDays(i.dueDate, d);
    return at > i.sentDay && at <= today && addDays(at, 1) >= today;
  });
  if (!ready.length) return null;
  const last = Math.max(...ready);
  return i.sent.includes(String(last)) ? null : last;
}

/** Reminders to clients (reminderDays in the creator's time zone). They stop when the plan ends or money was refunded. */
export async function runStudioReminders(now: Date = new Date()): Promise<number> {
  if (!(await studioOn())) return 0;
  const active = new Map<string, boolean>();
  return eachInvoice(
    (after) => prisma.studioInvoice.findMany({
      where: {
        status: { in: ['SENT', 'PARTIAL'] }, refundedCents: 0, ...(after ? { id: { gt: after } } : {}),
        dueDate: { gte: new Date(now.getTime() - WINDOW_DAYS * DAY_MS), lte: new Date(now.getTime() + WINDOW_DAYS * DAY_MS) },
        creator: { status: { notIn: ['LEFT', 'SUSPENDED'] }, studio: { remindersOn: true }, user: { deletedAt: null, suspendedAt: null } },
      },
      include: INCLUDE, orderBy: { id: 'asc' }, take: BATCH,
    }),
    async (inv) => {
      const settings = inv.creator.studio;
      if (!settings || !inv.dueDate || !inv.sentAt || localHour(now, settings.timeZone) < FIRST_HOUR) return false;
      const day = reminderDue(
        { dueDate: toDateOnly(inv.dueDate) as string, sentDay: localDay(inv.sentAt, settings.timeZone), days: settings.reminderDays, sent: inv.reminders.map((r) => r.kind) },
        localDay(now, settings.timeZone),
      );
      if (day === null) return false;
      const { userId } = inv.creator;
      if (!active.has(userId)) active.set(userId, await isStudio(userId, now));
      return active.get(userId) ? remindOnce(inv, String(day), now) : false;
    },
  );
}

/** Tell the creator once that an invoice is overdue. Not while Studio is switched off. */
export async function runStudioOverdue(now: Date = new Date()): Promise<number> {
  if (!(await studioOn())) return 0;
  return eachInvoice(
    (after) => prisma.studioInvoice.findMany({
      where: { ...waitingWhere(), overdueToldAt: null, dueDate: { lt: now }, ...(after ? { id: { gt: after } } : {}) },
      include: { client: { select: { name: true } }, creator: { select: { userId: true, studio: { select: { timeZone: true } } } } }, orderBy: { id: 'asc' }, take: BATCH,
    }),
    async (inv) => {
      const today = localDay(now, inv.creator.studio?.timeZone ?? 'America/New_York');
      if (!inv.dueDate || inv.dueDate >= fromDateOnly(today) || !overdueDays(inv, today)) return false;
      const claimed = await prisma.studioInvoice.updateMany({ where: { id: inv.id, overdueToldAt: null, status: { in: ['SENT', 'PARTIAL'] } }, data: { overdueToldAt: now } });
      if (!claimed.count) return false;
      tell(inv.creator.userId, 'studio.invoice_overdue', { invoiceId: inv.id }, 'Invoice overdue', `Balance due from ${inv.client.name} on invoice ${inv.number}: ${usd(balanceOf(inv))}.`);
      return true;
    },
  );
}

/** Safety net for lost webhooks: read unfinished checkouts at Stripe, and finish automatic refunds. */
export async function runStudioPaymentCheck(now: Date = new Date()): Promise<number> {
  const old = new Date(now.getTime() - 10 * 60_000);
  const pending = await prisma.studioPayment.findMany({
    where: { method: 'CARD', status: 'PENDING', createdAt: { lt: old } }, select: { id: true }, orderBy: { createdAt: 'asc' }, take: 50,
  });
  const extra = await prisma.studioPayment.findMany({
    where: { method: 'CARD', manualNote: OVERPAID_NOTE, status: { in: ['SUCCEEDED', 'PARTIALLY_REFUNDED'] } }, select: { id: true }, take: 50,
  });
  let n = 0;
  for (const [run, rows] of [[syncStudioPayment, pending], [refundOverpaid, extra]] as const) {
    for (const { id } of rows) {
      try {
        if (await run(id)) n++;
      } catch (err) {
        logger.warn({ err, paymentId: id }, 'Studio payment check failed');
      }
    }
  }
  return n;
}
