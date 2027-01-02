import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock('../src/lib/prisma', () => ({
  prisma: {
    businessRule: { findMany: vi.fn(async () => []) },
    subscription: {
      findMany: vi.fn(async ({ where: w }: any) => h.rows.filter((r) => r.reminderAt === null && r.periodEnd && r.periodEnd > w.periodEnd.gt && r.periodEnd <= w.periodEnd.lte)),
      findFirst: vi.fn(async ({ where: w }: any) => {
        const later = w.OR[1].periodEnd.gt;
        return h.rows.find((r) => r.userId === w.userId && r.id !== w.id.not && (r.periodEnd === null || r.periodEnd > later)) ?? null;
      }),
      updateMany: vi.fn(async ({ where: w, data }: any) => {
        const row = h.rows.find((r) => r.id === w.id && r.reminderAt === null);
        if (row) Object.assign(row, data);
        return { count: row ? 1 : 0 };
      }),
    },
  },
}));
vi.mock('../src/lib/tell', () => ({ tell: vi.fn() }));

import { runCompPlusReminders } from '../src/jobs/compPlusJobs';
import { tell } from '../src/lib/tell';

const NOW = new Date('2027-01-02T12:00:00Z');
const inDays = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const free = (id: string, periodEnd: Date | null, userId = 'ana') => ({ id, userId, store: 'COMP', status: 'ACTIVE', periodEnd, reminderAt: null });

beforeEach(() => {
  vi.mocked(tell).mockClear();
});

describe('free Plus ends soon', () => {
  it('is said 3 days before the end, and once', async () => {
    h.rows = [free('s1', inDays(30))];
    expect(await runCompPlusReminders(NOW)).toBe(0);
    expect(await runCompPlusReminders(inDays(26.9))).toBe(0);
    expect(await runCompPlusReminders(inDays(27))).toBe(1);
    expect(await runCompPlusReminders(inDays(28))).toBe(0);
    expect(tell).toHaveBeenCalledTimes(1);
    expect(vi.mocked(tell).mock.calls[0].slice(3)).toEqual(['Your free Plus ends soon', 'It ends on Feb 1, 2027. Choose a plan in the app to keep your perks.']);
  });

  it('is not said while another free plan goes on longer', async () => {
    h.rows = [free('s1', inDays(2)), free('s2', inDays(200))];
    expect(await runCompPlusReminders(NOW)).toBe(0);
    h.rows = [free('s1', inDays(2)), free('s2', null)];
    expect(await runCompPlusReminders(NOW)).toBe(0);
  });
});
