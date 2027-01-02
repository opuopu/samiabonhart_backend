import type { Prisma, Subscription } from '../../../generated/prisma/client';
import { dayNote, dayText } from '../../lib/dateText';
import { isActivePlan, studioGraceDays, studioReadOnlyAt } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';

// A payment that fails, or a plan that is over: shown in GET /plus/status and told once per period.

/** The store renews a little late sometimes. A plan that only ran past its date waits this long for news. */
export const RENEWAL_WAIT_MS = 24 * 60 * 60 * 1000;

type TRow = Pick<Subscription, 'store' | 'tier' | 'status' | 'periodEnd' | 'graceFrom' | 'updatedAt'> &
  Partial<Pick<Subscription, 'paymentFailedAt' | 'endedAt'>>;
export type TProblemKind = 'PAYMENT_FAILED' | 'ENDED';
type TProblem = { kind: TProblemKind; at: Date };

const isOver = (status: string) => status === 'EXPIRED' || status === 'CANCELLED';

/** What is wrong with this one plan. Null while it runs, and while a renewal may still come in. */
export function problemOf(r: TRow, now: Date): TProblem | null {
  const end = r.periodEnd;
  if (isOver(r.status)) return { kind: 'ENDED', at: r.endedAt ?? (end && end < r.updatedAt ? end : r.updatedAt) };
  const wait = r.store === 'COMP' ? 0 : RENEWAL_WAIT_MS;
  if (end && r.status !== 'PAYMENT_FAILED' && end.getTime() + wait <= now.getTime()) return { kind: 'ENDED', at: end };
  if (r.status === 'GRACE' || r.status === 'PAYMENT_FAILED') return { kind: 'PAYMENT_FAILED', at: r.paymentFailedAt ?? r.graceFrom ?? end ?? r.updatedAt };
  return null;
}

/** A running plan makes up for another one: Studio for all, Plus for Plus, and a plan chosen in the store for what it replaced. */
const covers = (good: TRow, bad: TRow) => good.tier === 'STUDIO' || bad.tier === 'PLUS' || good.store !== 'COMP';

/** The problem to show. Null when a running plan makes up for it. A plan in the store's days of grace comes first, then the newest. */
export function planProblem<T extends TRow>(rows: T[], now: Date = new Date()): (TProblem & { row: T }) | null {
  const good = rows.filter((r) => !problemOf(r, now));
  const inGrace = (r: T) => Number(r.status === 'GRACE' && isActivePlan(r, now));
  return (
    rows
      .flatMap((row) => {
        const p = problemOf(row, now);
        return p && !good.some((g) => covers(g, row)) ? [{ ...p, row }] : [];
      })
      .sort((a, b) => inGrace(b.row) - inGrace(a.row) || b.at.getTime() - a.at.getTime())[0] ?? null
  );
}

/** A new paid period: both notices may be sent again. */
export const NEW_PERIOD = { paymentFailedAt: null, paymentFailedToldAt: null, endedAt: null, endedToldAt: null } as const;

/** Since when it fails or is over, for a row that gets this status at `at`. What is known already stays. */
export function problemMarks(existing: (Pick<Subscription, 'status'> & Partial<Subscription>) | null, status: string, at: Date) {
  if (status === 'GRACE' || status === 'PAYMENT_FAILED') return { paymentFailedAt: existing?.paymentFailedAt ?? at };
  if (isOver(status) && !(existing && isOver(existing.status))) return { endedAt: at };
  return {};
}

function noticeOf(p: TProblem & { row: Subscription }, readOnlyAt: Date | null, now: Date) {
  const { row } = p;
  const studio = row.tier === 'STUDIO';
  const plan = studio ? 'Makora Studio' : row.store === 'COMP' ? 'free Makora Plus' : 'Makora Plus';
  const until = studio ? readOnlyAt : isActivePlan(row, now) ? row.periodEnd : null;
  const day = until && dayText(until);
  const when = until && day ? dayNote(until, day) : {};
  if (p.kind === 'PAYMENT_FAILED') {
    const state = day
      ? `${studio ? 'Studio keeps' : 'Your perks keep'} working until ${day}.`
      : studio ? 'Studio is read-only until the payment goes through.' : 'Your perks are paused until the payment goes through.';
    return { type: 'plus.payment_failed', when, title: `Payment for ${plan} failed`, body: `The app store could not take your payment. ${state} Update your payment method in your app store settings.` };
  }
  const body = studio
    ? `${day ? `You can keep using Studio until ${day}. After that it is read-only.` : 'Studio is read-only now.'} Nothing is deleted. Renew in the app to keep creating and sending.`
    : 'Your Plus perks have stopped. You can start a plan in the app at any time.';
  return { type: 'plus.ended', when, title: `Your ${plan} has ended`, body };
}

/** Tells the user about their problem, once per period. True when a notice went out now. */
export async function tellPlanProblem(userId: string, now: Date = new Date()): Promise<boolean> {
  const rows = await prisma.subscription.findMany({ where: { userId } });
  const p = planProblem(rows, now);
  if (!p) return false;
  const told = p.kind === 'ENDED' ? 'endedToldAt' : 'paymentFailedToldAt';
  if (p.row[told]) return false;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { deletedAt: true } });
  if (!user || user.deletedAt) return false;
  const readOnlyAt = p.row.tier === 'STUDIO' ? studioReadOnlyAt(rows, await studioGraceDays(), now) : null;
  // The status is part of the claim: a renewal in this moment wins. `at` is saved, because this write changes updatedAt.
  const claimed = await prisma.subscription.updateMany({
    where: { id: p.row.id, status: p.row.status, [told]: null },
    data: { [told]: now, ...(p.kind === 'ENDED' ? { endedAt: p.at } : { paymentFailedAt: p.at }) },
  });
  if (!claimed.count) return false;
  const n = noticeOf(p, readOnlyAt, now);
  tell(userId, n.type, { subscriptionId: p.row.id, tier: p.row.tier, problemAt: p.at, ...n.when }, n.title, n.body);
  return true;
}

/** How long the app says that a plan has ended. */
const ENDED_SHOWN_MS = 30 * 24 * 60 * 60 * 1000;

/** The problem the app shows. A plan that ended is old news after 30 days. */
export function shownProblem<T extends TRow>(rows: T[], now: Date = new Date()) {
  const p = planProblem(rows, now);
  return p?.kind === 'ENDED' && now.getTime() - p.at.getTime() > ENDED_SHOWN_MS ? null : p;
}

/** Plans that may have something to tell. tellPlanProblem decides. */
export const maybeProblem = (now: Date): Prisma.SubscriptionWhereInput => ({
  user: { deletedAt: null },
  OR: [
    { status: { in: ['GRACE', 'PAYMENT_FAILED'] }, paymentFailedToldAt: null },
    { status: { in: ['EXPIRED', 'CANCELLED'] }, endedToldAt: null },
    { status: { in: ['TRIAL', 'ACTIVE', 'GRACE'] }, endedToldAt: null, periodEnd: { lte: now } },
  ],
});
