import { prisma } from './prisma';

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

/** True when the user has Makora Studio right now (ADR-0026). Studio also counts as Plus. */
export async function isStudio(userId: string, now: Date = new Date()): Promise<boolean> {
  const sub = await prisma.subscription.findFirst({
    where: {
      userId,
      tier: 'STUDIO',
      status: { in: [...ACTIVE_STATUSES] },
      OR: [{ periodEnd: null }, { periodEnd: { gt: now } }],
    },
    select: { id: true },
  });
  return sub !== null;
}

type TPlanRow = { tier: 'PLUS' | 'STUDIO'; store: string; status: string; periodEnd: Date | null; updatedAt: Date };

/** The same rule as isPlus and isStudio, for a row that is already loaded. */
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
