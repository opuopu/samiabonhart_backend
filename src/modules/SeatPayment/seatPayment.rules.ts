import { getBusinessRule } from '../../lib/businessRules';

/** Defaults used when a BusinessRule row is missing. Same keys are in businessRuleKeys.ts for the seed. */
export const SEAT_RULE_DEFAULTS = {
  MEETUP_FEE_PERCENT: 10,
  WORKSHOP_FEE_PERCENT: 10,
  /** A member who cancels at least this many hours before the start gets a full refund. */
  SEAT_FULL_REFUND_HOURS: 24,
  /** Share refunded when a member cancels later than that (0 = nothing back). */
  SEAT_LATE_REFUND_RATE: 0,
  /** Minutes an unpaid seat is kept for the member before it is released. */
  SEAT_HOLD_MINUTES: 30,
  PAYOUT_DELAY_HOURS: 24,
  WORKSHOP_SEATS_MAX: 100,
} as const;

export type TSeatRuleKey = keyof typeof SEAT_RULE_DEFAULTS;

/** Read a number from BusinessRule; fall back to the default when the row is not seeded yet. */
export async function seatRule(key: TSeatRuleKey): Promise<number> {
  try {
    const v = await getBusinessRule<unknown>(key);
    const n = typeof v === 'number' ? v : Number(v);
    if (v !== undefined && v !== null && Number.isFinite(n)) return n;
  } catch (err) {
    // Only a missing row falls back; DB errors must surface.
    if (!(err instanceof Error && err.message.includes('is not set'))) throw err;
  }
  return SEAT_RULE_DEFAULTS[key];
}

/** Stripe does not accept card payments under 50 cents. */
export const MIN_SEAT_PRICE_CENTS = 50;
