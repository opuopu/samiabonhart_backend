import { prisma } from '../../lib/prisma';
import { ANALYTICS_KIND } from './analytics.constant';

/** A free user tapped a locked creator profile (ADR-0016). Only the user and the source are kept, never location. */
export async function recordLockedTap(userId: string, source?: string) {
  await prisma.analyticsEvent.create({
    data: { userId, kind: ANALYTICS_KIND.lockedTap, meta: source ? { source } : undefined },
  });
  return { recorded: true };
}

export const AnalyticsService = { recordLockedTap };
