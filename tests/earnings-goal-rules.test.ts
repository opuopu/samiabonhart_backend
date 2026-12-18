import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  businessRule: { findMany: vi.fn(), upsert: vi.fn() },
  auditLog: { create: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));

import { AdminService } from '../src/modules/Admin/admin.service';

let saved: Record<string, unknown> = {};
const set = (key: string, value: unknown) => AdminService.setRule('a1', key, value);
const rejected = async (key: string, value: unknown, message: RegExp) => {
  await expect(set(key, value)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(message) });
  expect(db.businessRule.upsert).not.toHaveBeenCalled();
  expect(db.auditLog.create).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  saved = {};
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.businessRule.findMany.mockImplementation(async () => Object.entries(saved).map(([key, value]) => ({ key, value })));
  db.businessRule.upsert.mockImplementation(async ({ where, create }: any) => ({ key: where.key, value: create.value }));
});

describe('admin saves an earnings goal rule', () => {
  it('rejects a starting price above the highest price', async () => {
    await rejected('EARNINGS_GOAL_RATE_DEFAULT_CENTS', 99999, /Starting price must be \$15 to \$500/);
    saved.EARNINGS_GOAL_RATE_MAX_CENTS = 20000;
    await rejected('EARNINGS_GOAL_RATE_DEFAULT_CENTS', 25000, /can't be higher than the highest price/);
  });

  it('rejects a highest price below the starting price', async () => {
    await rejected('EARNINGS_GOAL_RATE_MAX_CENTS', 5000, /can't be higher than the highest price/);
    saved.EARNINGS_GOAL_BOOKINGS_DEFAULT = 12;
    await rejected('EARNINGS_GOAL_BOOKINGS_MAX', 10, /can't be more than the most bookings/);
  });

  it('rejects values that are not whole numbers in range, and a price under the lowest offer price', async () => {
    await rejected('EARNINGS_GOAL_RATE_DEFAULT_CENTS', '7500', /whole number/);
    await rejected('EARNINGS_GOAL_BOOKINGS_DEFAULT', 2.5, /whole number/);
    await rejected('EARNINGS_GOAL_BOOKINGS_DEFAULT', -1, /must be 0 to 30/);
    await rejected('EARNINGS_GOAL_BOOKINGS_MAX', 0, /must be 1 to 100/);
    await rejected('EARNINGS_GOAL_NOTE', 'x'.repeat(201), /200 characters/);
    await rejected('EARNINGS_GOAL_OTHER', 1, /Unknown/);
    saved.MIN_OFFER_PRICE_CENTS = 3000;
    await rejected('EARNINGS_GOAL_RATE_DEFAULT_CENTS', 2000, /lowest offer price \(\$30\)/);
  });

  it('saves a valid change with its audit row', async () => {
    saved.EARNINGS_GOAL_RATE_MAX_CENTS = 80000;
    await expect(set('EARNINGS_GOAL_RATE_DEFAULT_CENTS', 50000)).resolves.toMatchObject({ value: 50000 });
    await expect(set('EARNINGS_GOAL_RATE_MAX_CENTS', 7500)).resolves.toMatchObject({ value: 7500 });
    await expect(set('EARNINGS_GOAL_BOOKINGS_MAX', 5)).resolves.toMatchObject({ value: 5 });
    await expect(set('EARNINGS_GOAL_NOTE', 'Illustrative only.')).resolves.toMatchObject({ value: 'Illustrative only.' });
    expect(db.businessRule.upsert).toHaveBeenCalledTimes(4);
    expect(db.auditLog.create).toHaveBeenCalledTimes(4);
  });

  it('leaves other rules alone', async () => {
    await expect(set('REQUEST_ASK_MAX', 4)).resolves.toMatchObject({ value: 4 });
    expect(db.businessRule.findMany).not.toHaveBeenCalled();
  });
});
