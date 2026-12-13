import { BUSINESS_RULE_DEFAULTS } from './businessRuleKeys';
import { getBusinessRule } from './businessRules';

/** Numeric BusinessRule; falls back to the seed default when the row is missing or not a number. */
export async function ruleNumber(key: string): Promise<number> {
  try {
    const v = Number(await getBusinessRule<unknown>(key));
    if (Number.isFinite(v)) return v;
  } catch {
    // missing row: use the default below
  }
  return Number(BUSINESS_RULE_DEFAULTS[key]?.value ?? 0);
}

/** Any BusinessRule value; falls back to the seed default when the row is missing. */
export async function ruleValue<T = unknown>(key: string): Promise<T> {
  try {
    const v = await getBusinessRule<T>(key);
    if (v !== undefined && v !== null) return v;
  } catch {
    // missing row: use the default below
  }
  return BUSINESS_RULE_DEFAULTS[key]?.value as T;
}

/** Yes/no BusinessRule. Accepts true/false and "true"/"false"; anything else uses the seed default. */
export async function ruleBool(key: string): Promise<boolean> {
  const v = await ruleValue<unknown>(key);
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return Boolean(BUSINESS_RULE_DEFAULTS[key]?.value);
}
