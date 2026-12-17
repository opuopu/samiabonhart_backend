import { beforeEach, describe, expect, it, vi } from 'vitest';

const rules: Record<string, unknown> = {};
const findFirst = vi.fn();

vi.mock('../src/lib/prisma', () => ({ prisma: { offer: { findFirst: (...a: unknown[]) => findFirst(...a) } } }));
vi.mock('../src/lib/businessRules', () => ({
  getBusinessRule: vi.fn(async (k: string) => {
    if (!(k in rules)) throw new Error('missing');
    return rules[k];
  }),
}));

import { CreatorSetupService } from '../src/modules/CreatorSetup/creatorSetup.service';

describe('earnings goal defaults', () => {
  beforeEach(() => {
    for (const k of Object.keys(rules)) delete rules[k];
    findFirst.mockReset().mockResolvedValue(null);
  });

  it('falls back to the seed defaults when no rows exist', async () => {
    const r = await CreatorSetupService.getEarningsGoal('u1');
    expect(r).toMatchObject({
      creatorSharePercent: 90,
      rateMinCents: 1500,
      rateMaxCents: 50000,
      rateStepCents: 500,
      rateDefaultCents: 7500,
      bookingsDefault: 5,
      bookingsMax: 30,
    });
    expect(r.note).toContain('Illustrative only');
  });

  it('uses the highest active offer price and asks for active offers only', async () => {
    findFirst.mockResolvedValue({ priceCents: 12000 });
    const r = await CreatorSetupService.getEarningsGoal('u1');
    expect(r.rateDefaultCents).toBe(12000);
    expect(findFirst.mock.calls[0][0]).toMatchObject({ where: { active: true, creator: { userId: 'u1' } }, orderBy: { priceCents: 'desc' } });
  });

  it('clamps the rate and bookings defaults', async () => {
    findFirst.mockResolvedValue({ priceCents: 900000 });
    rules.EARNINGS_GOAL_BOOKINGS_DEFAULT = 99;
    rules.EARNINGS_GOAL_BOOKINGS_MAX = 20;
    expect((await CreatorSetupService.getEarningsGoal('u1')).rateDefaultCents).toBe(50000);
    expect((await CreatorSetupService.getEarningsGoal('u1')).bookingsDefault).toBe(20);
    findFirst.mockResolvedValue({ priceCents: 100 });
    rules.EARNINGS_GOAL_BOOKINGS_DEFAULT = -4;
    const r = await CreatorSetupService.getEarningsGoal('u1');
    expect(r.rateDefaultCents).toBe(1500);
    expect(r.bookingsDefault).toBe(0);
  });

  it('derives the creator share from the fee and keeps max >= min', async () => {
    rules.PLATFORM_FEE_RATE = 0.15;
    rules.EARNINGS_GOAL_RATE_MAX_CENTS = 500;
    const r = await CreatorSetupService.getEarningsGoal('u1');
    expect(r.creatorSharePercent).toBe(85);
    expect(r.rateMaxCents).toBe(1500);
  });
});
