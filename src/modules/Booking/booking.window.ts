import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { fmtMinutes } from '../../lib/duration';
import type { TBookingKind } from './booking.constant';
import { rule } from './booking.rules';

// ADR-0019: how long a creator has to answer. The app shows exactly what this file returns.

const MIN = 60_000;
const HOUR_MIN = 60;

export type TWindowRules = {
  now: number;
  under6h: number;
  from6to24h: number;
  from1to3d: number;
  over3d: number;
  closeBeforeStart: number;
  minLead: number;
};

export type TWindow = { tooSoon: true; minutes: null; expiresAt: null } | { tooSoon: false; minutes: number; expiresAt: Date };

/** Earliest start in minutes from now. Never so early that the request would already be closed. */
export const minLeadOf = (r: TWindowRules) => Math.max(r.minLead, r.closeBeforeStart + 1);

/** Pure: the answer window. SCHEDULED needs startsAt; NOW ignores it. */
export function windowFor(kind: TBookingKind, startsAt: Date | null, now: Date, r: TWindowRules): TWindow {
  if (kind === 'NOW') {
    const minutes = Math.max(1, r.now);
    return { tooSoon: false, minutes, expiresAt: new Date(now.getTime() + minutes * MIN) };
  }
  if (!startsAt) throw new AppError(httpStatus.BAD_REQUEST, 'Please choose a start time');
  const lead = (startsAt.getTime() - now.getTime()) / MIN;
  if (lead < minLeadOf(r)) return { tooSoon: true, minutes: null, expiresAt: null };
  const limit =
    lead < 6 * HOUR_MIN ? r.under6h : lead <= 24 * HOUR_MIN ? r.from6to24h : lead <= 72 * HOUR_MIN ? r.from1to3d : r.over3d;
  const expires = Math.min(now.getTime() + Math.max(1, limit) * MIN, startsAt.getTime() - r.closeBeforeStart * MIN);
  return { tooSoon: false, minutes: Math.floor((expires - now.getTime()) / MIN), expiresAt: new Date(expires) };
}

export async function loadWindowRules(): Promise<TWindowRules> {
  const [now, under6h, from6to24h, from1to3d, over3d, closeBeforeStart, minLead] = await Promise.all([
    rule('REQUEST_WINDOW_NOW_MIN'),
    rule('REQUEST_WINDOW_UNDER_6H_MIN'),
    rule('REQUEST_WINDOW_6_24H_MIN'),
    rule('REQUEST_WINDOW_1_3D_MIN'),
    rule('REQUEST_WINDOW_OVER_3D_MIN'),
    rule('REQUEST_CLOSE_BEFORE_START_MIN'),
    rule('REQUEST_MIN_LEAD_MIN'),
  ]);
  return { now, under6h, from6to24h, from1to3d, over3d, closeBeforeStart, minLead };
}

/** GET /bookings/response-window */
export async function quoteWindow(kind: TBookingKind, startsAt: Date | null, now = new Date()) {
  const rules = await loadWindowRules();
  const w = windowFor(kind, startsAt, now, rules);
  return {
    kind,
    minutes: w.minutes,
    expiresAt: w.expiresAt,
    minLeadMinutes: minLeadOf(rules),
    tooSoon: w.tooSoon,
    askMax: await rule('REQUEST_ASK_MAX'),
    suggestAfterMinutes: await rule('REQUEST_SUGGEST_AFTER_MIN'),
  };
}

/** Deadline for a new request, or 400 when the start is too close. */
export async function deadlineFor(kind: TBookingKind, startsAt: Date | null, now: Date): Promise<Date> {
  const rules = await loadWindowRules();
  const w = windowFor(kind, startsAt, now, rules);
  if (w.tooSoon) throw new AppError(httpStatus.BAD_REQUEST, `Please choose a time at least ${fmtMinutes(minLeadOf(rules))} from now`);
  return w.expiresAt;
}
