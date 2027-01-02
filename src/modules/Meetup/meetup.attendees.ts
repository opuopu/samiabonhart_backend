import type { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { coverId, PERSON_SELECT, publicPerson, shortName } from '../../lib/publicPerson';
import { isLive } from '../CreatorProfile/creatorLive';

export const ATTENDEE_SELECT = {
  id: true, ...PERSON_SELECT,
  creator: { select: { id: true, status: true, idStatus: true, payoutReady: true, marketOpen: true } },
} satisfies Prisma.UserSelect;

export type TAttendeeRow = Prisma.UserGetPayload<{ select: typeof ATTENDEE_SELECT }>;

/** Everyone this person blocked or who blocked them. */
export async function blockedWith(userId: string): Promise<Set<string>> {
  const rows = await prisma.block.findMany({ where: { OR: [{ blockerId: userId }, { blockedId: userId }] }, select: { blockerId: true, blockedId: true } });
  return new Set(rows.map((b) => (b.blockerId === userId ? b.blockedId : b.blockerId)));
}

/**
 * The people going, as this viewer may see them. Blocked either way: left out. Private browsing: first name and photo
 * as before, and nothing that leads to their profile, so a stand-in for the user id too. firstName and photoUrl stay for older apps.
 */
export async function attendeesFor(viewerId: string, meetupId: string, rows: TAttendeeRow[], blocked: Set<string>) {
  const shown = rows.filter((u) => !blocked.has(u.id));
  const open = (u: TAttendeeRow) => u.id === viewerId || (!u.privateBrowsing && !u.deletedAt);
  const creatorOf = (u: TAttendeeRow) => (open(u) && u.creator && isLive(u.creator) ? u.creator.id : null);
  const creatorIds = shown.map(creatorOf).filter((id): id is string => id !== null);
  const saved = creatorIds.length
    ? await prisma.favorite.findMany({ where: { userId: viewerId, creatorId: { in: creatorIds } }, select: { creatorId: true } })
    : [];
  const following = new Set(saved.map((f) => f.creatorId));
  return shown.map((u) => {
    const creatorId = creatorOf(u);
    const person = publicPerson(u, u.id === viewerId);
    const displayName = person.displayName ?? person.handle;
    return {
      userId: open(u) ? u.id : coverId(meetupId, u.id),
      ...person,
      displayName,
      isCreator: creatorId !== null,
      creatorId,
      following: creatorId !== null && following.has(creatorId),
      firstName: u.deletedAt ? displayName : shortName({ displayName }),
      photoUrl: person.avatarUrl,
    };
  });
}
