export const SLOT_MIN = 30;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

type Window = { start: string; end: string };

/** Minutes the zone is ahead of UTC at the given instant. */
function offsetMin(at: Date, timeZone: string): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - at.getTime()) / 60_000);
}

/** Local wall-clock `date` + `minutes` in `timeZone`, as a UTC instant. */
export function zonedToUtc(date: string, minutes: number, timeZone: string): Date {
  const guess = Date.parse(`${date}T00:00:00Z`) + minutes * 60_000;
  const first = guess - offsetMin(new Date(guess), timeZone) * 60_000;
  return new Date(guess - offsetMin(new Date(first), timeZone) * 60_000);
}

export const toMin = (hhmm: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

/**
 * Availability JSON shape (set by the creator in PATCH /me/creator):
 * { timezone?: 'America/New_York', weekly?: { mon: [{ start: '09:00', end: '17:00' }], ... } }
 * Missing timezone = UTC. A day with no windows is closed.
 */
export function weeklyWindows(availability: unknown, date: string): { timezone: string; windows: Window[] } {
  const a = (availability ?? {}) as { timezone?: unknown; weekly?: Record<string, unknown> };
  let timezone = 'UTC';
  if (typeof a.timezone === 'string') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: a.timezone });
      timezone = a.timezone;
    } catch {
      /* bad zone: fall back to UTC */
    }
  }
  const day = DAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
  const raw = a.weekly?.[day];
  const windows = Array.isArray(raw)
    ? (raw as Window[]).filter((w) => w && typeof w.start === 'string' && typeof w.end === 'string')
    : [];
  return { timezone, windows };
}

/** 30-minute start times (ISO UTC) that fit a window, are in the future and miss every busy range. */
export function freeSlots(
  windows: Window[],
  date: string,
  timeZone: string,
  busy: number[][],
  now: Date,
): string[] {
  const out = new Set<number>();
  for (const w of windows) {
    const s = toMin(w.start);
    const e = toMin(w.end);
    if (Number.isNaN(s) || Number.isNaN(e)) continue;
    for (let m = s; m + SLOT_MIN <= e; m += SLOT_MIN) {
      const start = zonedToUtc(date, m, timeZone).getTime();
      const end = start + SLOT_MIN * 60_000;
      if (start <= now.getTime()) continue;
      if (busy.some(([bs, be]) => start < be && end > bs)) continue;
      out.add(start);
    }
  }
  return [...out].sort((x, y) => x - y).map((t) => new Date(t).toISOString());
}
