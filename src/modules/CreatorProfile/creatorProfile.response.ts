import { prisma } from '../../lib/prisma';

const WINDOW_MS = 90 * 86_400_000;
const MIN_ANSWERS = 3;

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * How long this creator takes to accept or decline a request, in whole minutes: the median over 90 days, null below
 * 3 answers. A chat offer is not a request: there the client accepts.
 */
export async function responseMinutes(creator: { id: string; userId: string }, now: Date): Promise<number | null> {
  const answers = await prisma.bookingEvent.findMany({
    where: {
      from: 'REQUESTED', to: { in: ['ACCEPTED', 'DECLINED'] }, actorId: creator.userId, at: { gte: new Date(now.getTime() - WINDOW_MS) },
      booking: { creatorId: creator.id, chatOfferId: null },
    },
    select: { at: true, booking: { select: { requestedAt: true, createdAt: true } } },
  });
  if (answers.length < MIN_ANSWERS) return null;
  const ms = median(answers.map((a) => Math.max(0, a.at.getTime() - (a.booking.requestedAt ?? a.booking.createdAt).getTime())));
  return Math.max(1, Math.round(ms / 60_000));
}
