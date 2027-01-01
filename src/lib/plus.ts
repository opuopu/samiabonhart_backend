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
