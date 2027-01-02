import { prisma } from './prisma';
import { ruleNumber } from './ruleNumber';

const DAY_MS = 86_400_000;

/** Statuses that still give Plus perks. GRACE keeps perks while the store retries billing. */
const ACTIVE_STATUSES = ['TRIAL', 'ACTIVE', 'GRACE'] as const;

/**
 * True when the user has Makora Plus right now. Always checked on the server from the
 * Subscription table (written by the RevenueCat webhook); never trusted from the app.
 */
export async function isPlus(userId: string, now: Date = new Date()): Promise<boolean> {
  const sub = await prisma.subscription.findFirst({
    where: {
      userId,
      status: { in: [...ACTIVE_STATUSES] },
      OR: [{ periodEnd: null }, { periodEnd: { gt: now } }],
    },
    select: { id: true },
  });
  return sub !== null;
}

type TStudioRow = { status: string; periodEnd: Date | null; graceFrom?: Date | null };

/** STUDIO_GRACE_DAYS: how long Studio stays fully usable after the paid period. */
export const studioGraceDays = async () => Math.max(0, await ruleNumber('STUDIO_GRACE_DAYS'));

/**
 * Until when this Studio plan opens Studio, in ms. The days of grace count from the end of the paid period, so
 * the later of that and the store's own grace counts, never both. Infinity = no end, 0 = not at all.
 */
const studioEnd = (r: TStudioRow, graceDays: number): number => {
  const plan = (ACTIVE_STATUSES as readonly string[]).includes(r.status) ? (r.periodEnd?.getTime() ?? Infinity) : 0;
  return Math.max(plan, r.graceFrom ? r.graceFrom.getTime() + graceDays * DAY_MS : 0);
};

/**
 * True when the user can use Makora Studio right now (ADR-0026), the days of grace after a plan included.
 * A running Studio plan also counts as Plus; the days of grace do not.
 */
export async function isStudio(userId: string, now: Date = new Date()): Promise<boolean> {
  const rows = await prisma.subscription.findMany({ where: { userId, tier: 'STUDIO' } });
  if (!rows.length) return false;
  const graceDays = await studioGraceDays();
  return rows.some((r) => studioEnd(r, graceDays) > now.getTime());
}

/**
 * The moment Studio turns read-only: only while it can still be used although the plan ended or its payment
 * failed. null = a plan is running, or Studio is not open (any more).
 */
export function studioReadOnlyAt(rows: (TStudioRow & { tier: string })[], graceDays: number, now: Date = new Date()): Date | null {
  const studio = rows.filter((r) => r.tier === 'STUDIO');
  if (studio.some((r) => r.status !== 'GRACE' && isActivePlan(r, now))) return null;
  const end = Math.max(0, ...studio.map((r) => studioEnd(r, graceDays)));
  return end > now.getTime() && Number.isFinite(end) ? new Date(end) : null;
}

type TPlanRow = { tier: 'PLUS' | 'STUDIO'; store: string; status: string; periodEnd: Date | null; updatedAt: Date };

/** The same rule as isPlus, for a row that is already loaded: the plan itself, without the days of grace of Studio. */
export const isActivePlan = (r: Pick<TPlanRow, 'status' | 'periodEnd'>, now: Date = new Date()): boolean =>
  (ACTIVE_STATUSES as readonly string[]).includes(r.status) && (!r.periodEnd || r.periodEnd > now);

/** The plan to show: active Studio, active Plus from a store, active free Plus, then the one that ended last. */
export function pickPlan<T extends TPlanRow>(rows: T[], now: Date = new Date()): T | null {
  const rank = (r: T) => (!isActivePlan(r, now) ? 3 : r.tier === 'STUDIO' ? 0 : r.store !== 'COMP' ? 1 : 2);
  const end = (r: T) => r.periodEnd?.getTime() ?? r.updatedAt.getTime();
  return [...rows].sort((a, b) => rank(a) - rank(b) || (rank(a) === 3 ? end(b) - end(a) : 0) || b.updatedAt.getTime() - a.updatedAt.getTime())[0] ?? null;
}

/** The plan this user has now, and whether only the store can cancel it. */
export async function currentPlan(userId: string, now: Date = new Date()): Promise<{ tier: 'PLUS' | 'STUDIO' | null; inStore: boolean }> {
  const plan = pickPlan(await prisma.subscription.findMany({ where: { userId } }), now);
  return plan && isActivePlan(plan, now) ? { tier: plan.tier, inStore: plan.store !== 'COMP' } : { tier: null, inStore: false };
}
