import { prisma } from './prisma';

const TTL_MS = 60_000;

let cache: Map<string, unknown> | null = null;
let loadedAt = 0;

async function load(): Promise<Map<string, unknown>> {
  if (cache && Date.now() - loadedAt < TTL_MS) return cache;
  const rows = await prisma.businessRule.findMany();
  cache = new Map(rows.map((r) => [r.key, r.value as unknown]));
  loadedAt = Date.now();
  return cache;
}

/** Read one config value. Throws if the key is missing (seed not run). */
export async function getBusinessRule<T = unknown>(key: string): Promise<T> {
  const rules = await load();
  if (!rules.has(key)) {
    throw new Error(`BusinessRule "${key}" is not set`);
  }
  return rules.get(key) as T;
}

/** Drop the cache (call after an admin edits a rule, and in tests). */
export function clearBusinessRuleCache(): void {
  cache = null;
  loadedAt = 0;
}
