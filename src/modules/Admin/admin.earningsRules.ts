import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { BUSINESS_RULE_DEFAULTS } from '../../lib/businessRuleKeys';
import { prisma } from '../../lib/prisma';

// Same limits as the admin Business rules page (rulesMeta.ts). Money is in cents.
type Limit = { label: string; min: number; max: number; cents?: boolean };
const LIMITS: Record<string, Limit> = {
  EARNINGS_GOAL_BOOKINGS_DEFAULT: { label: 'Starting bookings', min: 0, max: 30 },
  EARNINGS_GOAL_BOOKINGS_MAX: { label: 'Most bookings on the slider', min: 1, max: 100 },
  EARNINGS_GOAL_RATE_DEFAULT_CENTS: { label: 'Starting price', min: 1500, max: 50000, cents: true },
  EARNINGS_GOAL_RATE_MAX_CENTS: { label: 'Highest price on the slider', min: 1500, max: 1000000, cents: true },
};
const NOTE_KEY = 'EARNINGS_GOAL_NOTE';
const NOTE_MAX = 200;
const MIN_PRICE_KEY = 'MIN_OFFER_PRICE_CENTS';

// [default, max, message]: a default can never be above its max.
const PAIRS: [string, string, string][] = [
  ['EARNINGS_GOAL_BOOKINGS_DEFAULT', 'EARNINGS_GOAL_BOOKINGS_MAX', "Starting bookings can't be more than the most bookings on the slider"],
  ['EARNINGS_GOAL_RATE_DEFAULT_CENTS', 'EARNINGS_GOAL_RATE_MAX_CENTS', "Starting price can't be higher than the highest price on the slider"],
];

const bad = (message: string) => new AppError(httpStatus.BAD_REQUEST, message);
const show = (l: Limit, n: number) => (l.cents ? `$${n / 100}` : String(n));

export const isEarningsGoalRule = (key: string) => key.startsWith('EARNINGS_GOAL_');

/** Throws 400 when an earnings goal rule would not fit its limits or the other saved earnings goal values. */
export async function assertEarningsGoalRule(key: string, value: unknown): Promise<void> {
  if (key === NOTE_KEY) {
    if (typeof value !== 'string') throw bad('The note must be text');
    if (value.trim().length > NOTE_MAX) throw bad(`Keep the note to ${NOTE_MAX} characters or fewer`);
    return;
  }
  const limit = LIMITS[key];
  if (!limit) throw bad('Unknown earnings goal rule');
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw bad(`${limit.label} must be a whole number${limit.cents ? ' of cents' : ''}`);
  }
  if (value < limit.min || value > limit.max) {
    throw bad(`${limit.label} must be ${show(limit, limit.min)} to ${show(limit, limit.max)}`);
  }

  // Check against the other values as they are saved now (seed default when a row is missing).
  const keys = [...Object.keys(LIMITS), MIN_PRICE_KEY];
  const rows = await prisma.businessRule.findMany({ where: { key: { in: keys } } });
  const saved = new Map(rows.map((r) => [r.key, r.value as unknown]));
  const current = (k: string): number | null => {
    const v = k === key ? value : saved.has(k) ? saved.get(k) : BUSINESS_RULE_DEFAULTS[k]?.value;
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };

  for (const [low, high, message] of PAIRS) {
    if (key !== low && key !== high) continue;
    const lo = current(low);
    const hi = current(high);
    if (lo !== null && hi !== null && lo > hi) throw bad(message);
  }
  if (limit.cents) {
    const minPrice = current(MIN_PRICE_KEY);
    if (minPrice !== null && value < minPrice) {
      throw bad(`${limit.label} can't be lower than the lowest offer price ($${minPrice / 100})`);
    }
  }
}
