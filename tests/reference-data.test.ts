import { readFileSync } from 'fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  businessRule: { createMany: vi.fn() },
  legalPage: { createMany: vi.fn() },
  city: { count: vi.fn(), createMany: vi.fn() },
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));

import { BUSINESS_RULE_DEFAULTS } from '../src/lib/businessRuleKeys';
import { ensureReferenceData } from '../src/lib/referenceData';

describe('ensureReferenceData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.businessRule.createMany.mockResolvedValue({ count: 3 });
    db.legalPage.createMany.mockResolvedValue({ count: 2 });
    db.city.createMany.mockResolvedValue({ count: 5 });
  });

  it('adds every rule and legal page without overwriting existing rows', async () => {
    db.city.count.mockResolvedValue(0);
    expect(await ensureReferenceData()).toEqual({ rules: 3, legalPages: 2, cities: 5 });
    const rules = db.businessRule.createMany.mock.calls[0][0];
    expect(rules.skipDuplicates).toBe(true);
    expect(rules.data).toHaveLength(Object.keys(BUSINESS_RULE_DEFAULTS).length);
    const pages = db.legalPage.createMany.mock.calls[0][0];
    expect(pages.skipDuplicates).toBe(true);
    expect(pages.data.map((p: { slug: string }) => p.slug)).toContain('terms');
  });

  it('starts with the same three markets as migration 0031', async () => {
    db.city.count.mockResolvedValue(0);
    await ensureReferenceData();
    const on = db.city.createMany.mock.calls[0][0].data.filter((c: any) => c.signupOpen);
    expect(on.map((c: any) => [c.name, c.label, c.region, c.signupRadiusMi])).toEqual([
      ['Miami', 'Miami-Dade', 'FL', 25], ['Broward', undefined, 'FL', 25], ['Palm Beach', undefined, 'FL', 25],
    ]);
    const sql = readFileSync('prisma/migrations/0031_markets/migration.sql', 'utf8');
    for (const c of on.slice(1)) expect(sql).toContain(`('${c.name}', ${c.lat}, ${c.lng})`);
    const seed = readFileSync('prisma/seed.ts', 'utf8');
    for (const c of on) expect(seed).toContain(`{ name: '${c.name}',${c.label ? ` label: '${c.label}',` : ''} region: 'FL', country: 'US', lat: ${c.lat}, lng: ${c.lng}, signupOpen: true, signupRadiusMi: 25 }`);
  });

  it('leaves the city list alone once there is one', async () => {
    db.city.count.mockResolvedValue(1);
    await ensureReferenceData();
    expect(db.city.createMany).not.toHaveBeenCalled();
  });
});
