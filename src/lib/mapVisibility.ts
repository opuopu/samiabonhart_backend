import { Prisma } from '../../generated/prisma/client';
import type { MapVisibility } from '../../generated/prisma/client';
import { prisma } from './prisma';

/**
 * Settings "Who can see your area".
 * EVERYONE: no change. BOOKED: only people with an accepted booking together. NOBODY: no one.
 * Creators: decides who finds them on Discover and the map. Clients: decides who sees their city.
 */

/** Discover rows (alias u = creator user, cp = creator profile): may this viewer see the creator? */
export const creatorVisibleSql = (viewerId: string) => Prisma.sql`(u."mapVisibility" = 'EVERYONE' OR (u."mapVisibility" = 'BOOKED' AND EXISTS (
  SELECT 1 FROM "bookings" bk WHERE bk."creatorId" = cp."id" AND bk."clientId" = ${viewerId} AND bk."acceptedAt" IS NOT NULL)))`;

/** True when the two people have a booking that was accepted, either side as client. */
export async function bookedTogether(a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  const n = await prisma.booking.count({
    where: {
      acceptedAt: { not: null },
      OR: [
        { clientId: a, creator: { userId: b } },
        { clientId: b, creator: { userId: a } },
      ],
    },
  });
  return n > 0;
}

/** May the viewer see the owner's approximate area? */
export async function areaVisible(viewerId: string, ownerId: string, visibility: MapVisibility): Promise<boolean> {
  if (viewerId === ownerId) return true;
  if (visibility === 'NOBODY') return false;
  if (visibility === 'BOOKED') return bookedTogether(viewerId, ownerId);
  return true;
}
