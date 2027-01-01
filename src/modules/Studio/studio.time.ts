import { zonedToUtc } from '../Discovery/discovery.slots';

export const DAY_MS = 86_400_000;

export const isTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** The calendar day (YYYY-MM-DD) in this zone at the given instant. */
export function localDay(at: Date, timeZone: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at).map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}`;
}

/** YYYY-MM-DD plus a number of days. */
export const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The instant this local day starts. The day ends where the next one starts. */
export const dayStart = (day: string, timeZone: string): Date => zonedToUtc(day, 0, timeZone);

/** Columns of type date: stored at midnight UTC, sent as YYYY-MM-DD. */
export const toDateOnly = (d: Date | null): string | null => (d ? d.toISOString().slice(0, 10) : null);
export const fromDateOnly = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

/** "Mon, Jan 4, 3:00 PM" in this zone. */
export const localTimeText = (at: Date, timeZone: string): string =>
  new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(at);
