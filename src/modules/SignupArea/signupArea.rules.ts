import { haversineMi } from '../../lib/geo';
import { cityKey } from '../Admin/admin.gaps';

// Pure rules for "is Makora open where this person is" (ADR-0024). No database here.

export type TPlaceOf = { lat: number | null; lng: number | null; homeCity: string | null };
export type TArea = { name: string; label?: string | null; lat: number | null; lng: number | null; signupRadiusMi: number };

export const hasPoint = <T extends { lat: number | null; lng: number | null }>(p: T): p is T & { lat: number; lng: number } =>
  p.lat != null && p.lng != null;

const sameCity = (a: string | null | undefined, b: string) => !!a && cityKey(a) !== '' && cityKey(a) === cityKey(b);

/** The saved point decides. The city name counts only for someone without a point. */
export function inArea(who: TPlaceOf, area: TArea): boolean {
  if (hasPoint(who)) return hasPoint(area) && haversineMi(who.lat, who.lng, area.lat, area.lng) <= area.signupRadiusMi;
  return sameCity(who.homeCity, area.name);
}

/** The market a person belongs to: an On one before others, then the nearest. */
export function marketOf<T extends TArea & { signupOpen: boolean }>(who: TPlaceOf, cities: T[]): T | null {
  const away = (c: T) => (hasPoint(who) && hasPoint(c) ? haversineMi(who.lat, who.lng, c.lat, c.lng) : 0);
  return cities.filter((c) => inArea(who, c)).sort((a, b) => Number(b.signupOpen) - Number(a.signupOpen) || away(a) - away(b))[0] ?? null;
}

export type TWaiting = { userId: string; place: string | null; user: TPlaceOf };

type TNamed = Pick<TArea, 'name' | 'label'>;
const isPlace = (place: string | null, c: TNamed) => sameCity(place, c.name) || sameCity(place, c.label ?? '');

/**
 * Is this city news for someone on the list? The place they picked decides when it is a city we know (by name or label).
 * Otherwise their saved point does, or their home city without a point. `known` = all cities.
 */
export function waitsFor(w: TWaiting, city: TArea, known: TNamed[]): boolean {
  if (!hasPoint(city)) return false;
  if (isPlace(w.place, city)) return true;
  return !known.some((c) => isPlace(w.place, c)) && inArea(w.user, city);
}

/** People per place, most first. Same text in another case is one place. */
export function countPlaces(waiting: TWaiting[], max: number) {
  const out = new Map<string, { place: string; count: number }>();
  for (const w of waiting) {
    const place = w.place?.trim() || w.user.homeCity?.trim() || 'Unknown';
    const key = place.toLowerCase();
    const row = out.get(key) ?? { place, count: 0 };
    row.count++;
    out.set(key, row);
  }
  return [...out.values()].sort((a, b) => b.count - a.count || a.place.localeCompare(b.place)).slice(0, max);
}
