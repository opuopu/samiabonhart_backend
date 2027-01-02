import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { maybeProblem, tellPlanProblem } from '../modules/Plus/plus.problem';

const BATCH = 200;

/** Every night: plans that ended by date (free Plus has no store that tells us), and notices a store message did not send. */
export async function runPlanProblems(now: Date = new Date()): Promise<number> {
  let sent = 0;
  let after = '';
  for (;;) {
    const rows = await prisma.subscription.findMany({ where: { ...maybeProblem(now), id: { gt: after } }, select: { id: true, userId: true }, orderBy: { id: 'asc' }, take: BATCH });
    if (!rows.length) return sent;
    for (const userId of new Set(rows.map((r) => r.userId))) {
      try {
        if (await tellPlanProblem(userId, now)) sent++;
      } catch (err) {
        logger.warn({ err, userId }, 'plan notice skipped');
      }
    }
    after = rows[rows.length - 1].id;
  }
}
