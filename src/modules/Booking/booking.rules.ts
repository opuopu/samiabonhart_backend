import { getBusinessRule } from '../../lib/businessRules';
import { BOOKING_RULE_DEFAULTS, TBookingRuleKey } from './booking.constant';

/** Read a number from BusinessRule; fall back to the default when the row is not seeded yet. */
export async function rule(key: TBookingRuleKey): Promise<number> {
  try {
    const v = await getBusinessRule<unknown>(key);
    const n = typeof v === 'number' ? v : Number(v);
    if (Number.isFinite(n)) return n;
  } catch (err) {
    // Only a missing row falls back; DB errors must surface.
    if (!(err instanceof Error && err.message.includes('is not set'))) throw err;
  }
  return BOOKING_RULE_DEFAULTS[key];
}
