import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/prisma', () => ({ prisma: {} }));

import { nextPayout } from '../src/modules/Payment/payment.earnings';

const at = (s: string) => new Date(s);
const NOW = at('2026-12-21T12:00:00Z'); // Monday

describe('next payout', () => {
  it('nothing pending: null', () => {
    expect(nextPayout([], NOW)).toBeNull();
  });

  it('earliest scheduled day and everything due by the end of that day', () => {
    const rows = [
      { amountCents: 50_00, scheduledFor: at('2026-12-25T09:00:00Z') },
      { amountCents: 36_00, scheduledFor: at('2026-12-25T20:00:00Z') },
      { amountCents: 99_00, scheduledFor: at('2026-12-28T09:00:00Z') },
    ];
    expect(nextPayout(rows, NOW)).toEqual({ date: '2026-12-25T09:00:00.000Z', amountCents: 86_00 });
  });

  it('a transfer with no date or already due counts as today', () => {
    const rows = [
      { amountCents: 10_00, scheduledFor: null },
      { amountCents: 5_00, scheduledFor: at('2026-12-20T00:00:00Z') },
      { amountCents: 7_00, scheduledFor: at('2026-12-23T00:00:00Z') },
    ];
    expect(nextPayout(rows, NOW)).toEqual({ date: NOW.toISOString(), amountCents: 15_00 });
  });
});
