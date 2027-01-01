import { dayNote, dayText } from '../lib/dateText';
import { logger } from '../lib/logger';
import { LEDGER_STATUS } from '../modules/Booking/booking.constant';
import { prisma } from '../lib/prisma';
import { tell } from '../lib/tell';
import { CREDIT_EXPIRED_REASON, creditRule } from '../modules/Credit/credit.service';

// Both jobs are safe to run twice: every change is a compare-and-set on the grant row.

const BATCH = 100;
const MAX_BATCHES = 50; // daily job: work through the backlog, but never loop forever
const DAY_MS = 24 * 60 * 60 * 1000;
const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Grants past expiresAt with credit left: write off the rest (negative EXPIRED line, remainingCents 0). */
export async function runCreditExpiry(now = new Date()): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const { seen, done } = await expireBatch(now);
    total += done;
    if (seen < BATCH || done === 0) break;
  }
  return total;
}

async function expireBatch(now: Date): Promise<{ seen: number; done: number }> {
  const due = await prisma.creditEntry.findMany({
    where: { expiresAt: { lte: now }, remainingCents: { gt: 0 } },
    select: { id: true, userId: true, remainingCents: true },
    take: BATCH,
  });
  let done = 0;
  for (const g of due) {
    const left = g.remainingCents ?? 0;
    try {
      const wrote = await prisma.$transaction(async (tx) => {
        const hit = await tx.creditEntry.updateMany({ where: { id: g.id, remainingCents: left }, data: { remainingCents: 0 } });
        if (hit.count !== 1) return false; // spent or written off in between
        await tx.creditEntry.create({ data: { userId: g.userId, amountCents: -left, reason: CREDIT_EXPIRED_REASON } });
        await tx.ledgerEntry.create({
          data: { userId: g.userId, kind: 'CREDIT_EXPIRE', amountCents: left, status: LEDGER_STATUS.done, idempotencyKey: `credit-expire:${g.id}` },
        });
        return true;
      });
      if (wrote) done++;
    } catch (err) {
      logger.warn({ err, creditEntryId: g.id }, 'credit expiry skipped');
    }
  }
  return { seen: due.length, done };
}

/** Once per grant, CREDIT_EXPIRY_REMINDER_DAYS before it expires: tell the user how much runs out and when. */
export async function runCreditExpiryReminders(now = new Date()): Promise<number> {
  const days = await creditRule('CREDIT_EXPIRY_REMINDER_DAYS');
  const due = await prisma.creditEntry.findMany({
    where: { expiresAt: { gt: now, lte: new Date(now.getTime() + days * DAY_MS) }, remainingCents: { gt: 0 }, reminderAt: null },
    select: { id: true, userId: true, remainingCents: true, expiresAt: true },
    take: BATCH,
  });
  const perUser = new Map<string, { cents: number; expiresAt: Date }>();
  for (const g of due) {
    const hit = await prisma.creditEntry.updateMany({ where: { id: g.id, reminderAt: null }, data: { reminderAt: now } });
    if (hit.count !== 1 || !g.expiresAt) continue;
    const cur = perUser.get(g.userId);
    perUser.set(g.userId, {
      cents: (cur?.cents ?? 0) + (g.remainingCents ?? 0),
      expiresAt: cur && cur.expiresAt < g.expiresAt ? cur.expiresAt : g.expiresAt,
    });
  }
  for (const [userId, r] of perUser) {
    tell(
      userId,
      'credit.expiring',
      { amountCents: r.cents, expiresAt: r.expiresAt.toISOString(), ...dayNote(r.expiresAt, dayText(r.expiresAt)) },
      'Your Makora credit is expiring',
      `${dollars(r.cents)} of credit expires on ${dayText(r.expiresAt)}. Use it on your next booking.`,
    );
  }
  return perUser.size;
}
