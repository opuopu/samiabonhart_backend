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

  it('leaves the city list alone once there is one', async () => {
    db.city.count.mockResolvedValue(1);
    await ensureReferenceData();
    expect(db.city.createMany).not.toHaveBeenCalled();
  });
});
