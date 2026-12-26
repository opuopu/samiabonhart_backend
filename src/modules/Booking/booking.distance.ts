import { prisma } from '../../lib/prisma';
import { MILES_TO_METERS } from '../Discovery/discovery.constant';
import { haversineMi, roundMi } from '../Discovery/discovery.service';

type TRow = { id: string; clientId: string; format?: string | null };

/**
 * Creator view: whole miles from the creator's saved area to the client's, for in-person bookings.
 * Both points are already rounded to about 1 km and never leave the server. Null when either is missing
 * or the client hides their area (Settings "Who can see your area" other than everyone).
 */
export async function creatorDistances(creatorUserId: string, rows: TRow[]): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const inPerson = rows.filter((r) => (r.format ?? 'IN_PERSON') === 'IN_PERSON');
  if (inPerson.length === 0) return out;
  const users = await prisma.user.findMany({
    where: { id: { in: [creatorUserId, ...new Set(inPerson.map((r) => r.clientId))] } },
    select: { id: true, lat: true, lng: true, mapVisibility: true },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  const me = byId.get(creatorUserId);
  for (const r of inPerson) {
    const c = byId.get(r.clientId);
    const ok = me?.lat != null && me.lng != null && c?.lat != null && c.lng != null && c.mapVisibility === 'EVERYONE';
    out.set(r.id, ok ? roundMi(haversineMi(me.lat!, me.lng!, c.lat!, c.lng!) * MILES_TO_METERS) : null);
  }
  return out;
}
