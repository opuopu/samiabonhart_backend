import { prisma } from '../../lib/prisma';
import { MILES_TO_METERS } from '../Discovery/discovery.constant';
import { haversineMi, roundMi } from '../Discovery/discovery.service';
import { marketOf } from '../SignupArea/signupArea.rules';

type TRow = { id: string; clientId: string; format?: string | null };
/** What a creator may know of the client's place before accepting: whole miles and the name of the city. */
export type TClientArea = { distanceMi: number | null; areaName: string | null };

export const NO_AREA: TClientArea = { distanceMi: null, areaName: null };

/**
 * Creator view: whole miles from the creator's saved area to the client's, and the city the client's area is in,
 * for in-person bookings. Both points are already rounded to about 1 km and never leave the server. Null when either
 * is missing or the client hides their area (Settings "Who can see your area" other than everyone).
 * The name comes from our own list of cities, never from text the client typed.
 */
export async function clientAreas(creatorUserId: string, rows: TRow[]): Promise<Map<string, TClientArea>> {
  const out = new Map<string, TClientArea>();
  const inPerson = rows.filter((r) => (r.format ?? 'IN_PERSON') === 'IN_PERSON');
  if (inPerson.length === 0) return out;
  const users = await prisma.user.findMany({
    where: { id: { in: [creatorUserId, ...new Set(inPerson.map((r) => r.clientId))] } },
    select: { id: true, lat: true, lng: true, mapVisibility: true },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  const me = byId.get(creatorUserId);
  const shown = (id: string) => {
    const c = byId.get(id);
    return c?.lat != null && c.lng != null && c.mapVisibility === 'EVERYONE' ? { lat: c.lat, lng: c.lng } : null;
  };
  const cities = inPerson.some((r) => shown(r.clientId))
    ? await prisma.city.findMany({ select: { name: true, label: true, lat: true, lng: true, signupOpen: true, signupRadiusMi: true } })
    : [];
  for (const r of inPerson) {
    const c = shown(r.clientId);
    const city = c ? marketOf({ ...c, homeCity: null }, cities) : null;
    out.set(r.id, {
      distanceMi: c && me?.lat != null && me.lng != null ? roundMi(haversineMi(me.lat, me.lng, c.lat, c.lng) * MILES_TO_METERS) : null,
      areaName: city ? (city.label ?? city.name) : null,
    });
  }
  return out;
}
