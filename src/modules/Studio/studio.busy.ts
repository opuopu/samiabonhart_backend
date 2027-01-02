import type { Prisma } from '../../../generated/prisma/client';
import { studioOn } from './studio.access';
import { lockCreator } from './studio.rules';

// What is in a creator's Studio calendar also takes the time on Makora (ADR-0026): own events and accepted
// booking-link requests. Requests still waiting do not. While Studio is switched off the creator cannot see or change
// own events, so those take no time; a client whose booking was accepted still comes, so that time stays taken.
// Only the times leave this file, never what the event is.

type Db = Pick<Prisma.TransactionClient, 'studioEvent'>;
type TSession = { creatorId: string; startsAt: Date; durationMin: number };

/** The same answer a client gets when another booking has the time. */
export const CREATOR_NOT_FREE = 'The creator is not free at this time any more';

/** Start and end, in milliseconds, of everything that touches this stretch of time. */
export async function studioTimes(db: Db, creatorId: string, from: Date, to: Date): Promise<[number, number][]> {
  const where: Prisma.StudioEventWhereInput = { creatorId, startsAt: { lt: to }, endsAt: { gt: from } };
  if (!(await studioOn())) where.request = { status: 'ACCEPTED' };
  const rows = await db.studioEvent.findMany({ where, select: { startsAt: true, endsAt: true } });
  return rows.map((e) => [e.startsAt.getTime(), e.endsAt.getTime()]);
}

export const studioBusy = async (db: Db, s: TSession): Promise<boolean> =>
  (await studioTimes(db, s.creatorId, s.startsAt, new Date(s.startsAt.getTime() + s.durationMin * 60_000))).length > 0;

/** The same check, safe against a booking-link request that is accepted at this moment. Take it before locking the creator's row. */
export async function studioBusyLocked(tx: Prisma.TransactionClient, s: TSession): Promise<boolean> {
  await lockCreator(tx, s.creatorId, 'times');
  return studioBusy(tx, s);
}
