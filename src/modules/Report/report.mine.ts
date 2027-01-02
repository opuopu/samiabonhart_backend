import { prisma } from '../../lib/prisma';

/** Which of these reviews this person has reported, also when the team closed the report. One query for a whole list. */
export async function reportedReviews(userId: string, reviewIds: string[]): Promise<Set<string>> {
  if (reviewIds.length === 0) return new Set();
  const rows = await prisma.report.findMany({ where: { reviewKey: { in: reviewIds.map((id) => `${userId}:${id}`) } }, select: { reviewId: true } });
  return new Set(rows.flatMap((r) => (r.reviewId ? [r.reviewId] : [])));
}
