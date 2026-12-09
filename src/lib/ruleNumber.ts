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
