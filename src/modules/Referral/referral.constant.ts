import { BUSINESS_RULE_DEFAULTS } from '../../lib/businessRuleKeys';
import { ruleNumber } from '../../lib/ruleNumber';

/** Machine-readable codes the apps switch on (ADR-0021). */
export const REFERRAL_ERROR = {
  invalid: 'INVALID_CODE',
  own: 'OWN_CODE',
  notNew: 'NOT_NEW_CLIENT',
  already: 'ALREADY_REFERRED',
  notCreator: 'NOT_APPROVED_CREATOR',
  amountChanged: 'AMOUNT_CHANGED',
} as const;

export const REFERRAL_RULE_KEYS = ['REFERRAL_DISCOUNT_CENTS', 'REFERRAL_MIN_BOOKING_CENTS'] as const;
export const isReferralRule = (key: string) => (REFERRAL_RULE_KEYS as readonly string[]).includes(key);
export const isWholeCents = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** Public code checks per IP, and redeem attempts per user, in the window. */
export const CHECK_LIMIT = { windowMs: 15 * 60_000, limit: 30 };
export const REDEEM_LIMIT = { windowMs: 15 * 60_000, limit: 10 };

export const normalizeCode = (raw: string) => raw.trim().toUpperCase();

export type TReferralTerms = { discountCents: number; minBookingCents: number };

/** A stored value that is not whole cents is ignored: it must never reach the money maths. */
async function cents(key: (typeof REFERRAL_RULE_KEYS)[number]): Promise<number> {
  const v = await ruleNumber(key);
  return isWholeCents(v) ? v : Number(BUSINESS_RULE_DEFAULTS[key].value);
}

export async function referralTerms(): Promise<TReferralTerms> {
  const [discountCents, minBookingCents] = await Promise.all([cents('REFERRAL_DISCOUNT_CENTS'), cents('REFERRAL_MIN_BOOKING_CENTS')]);
  return { discountCents, minBookingCents };
}
