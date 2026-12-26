import { describe, expect, it } from 'vitest';
import { TRANSITIONS } from '../../src/modules/Booking/booking.constant';
import { assertTransition, canTransition } from '../../src/modules/Booking/booking.machine';

// Expected table written out from BOOK-03 / data-model.md, independent of the code.
const ALLOWED = new Set([
  'REQUESTED>ACCEPTED',
  'REQUESTED>DECLINED',
  'REQUESTED>EXPIRED',
  'REQUESTED>CANCELLED_BY_CLIENT',
  'REQUESTED>TAKEN',
  'ACCEPTED>ON_THE_WAY',
  'ACCEPTED>STARTED',
  'ACCEPTED>CANCELLED_BY_CLIENT',
  'ACCEPTED>CANCELLED_BY_CREATOR',
  'ON_THE_WAY>STARTED',
  'ON_THE_WAY>CANCELLED_BY_CLIENT',
  'ON_THE_WAY>CANCELLED_BY_CREATOR',
  'STARTED>DELIVERED',
  'STARTED>DISPUTED',
  'STARTED>REFUNDED', // no-delivery refund only
  'DELIVERED>RELEASED',
  'DELIVERED>DISPUTED',
  'DELIVERED>CHANGES_REQUESTED',
  'CHANGES_REQUESTED>DELIVERED',
  'CHANGES_REQUESTED>DISPUTED',
  'CHANGES_REQUESTED>REFUNDED', // no new version by the due date
  'DISPUTED>RELEASED',
  'DISPUTED>REFUNDED',
]);

const STATUSES = Object.keys(TRANSITIONS) as (keyof typeof TRANSITIONS)[];

describe('booking status machine', () => {
  it('covers all 14 statuses', () => {
    expect(STATUSES).toHaveLength(14);
  });

  for (const from of STATUSES) {
    for (const to of STATUSES) {
      const allowed = ALLOWED.has(`${from}>${to}`);
      it(`${from} -> ${to} is ${allowed ? 'allowed' : 'denied'}`, () => {
        expect(canTransition(from, to)).toBe(allowed);
        if (allowed) expect(() => assertTransition(from, to)).not.toThrow();
        else expect(() => assertTransition(from, to)).toThrow(/cannot move/);
      });
    }
  }

  it('terminal statuses have no exits', () => {
    for (const s of ['RELEASED', 'DECLINED', 'EXPIRED', 'CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR', 'REFUNDED', 'TAKEN'] as const) {
      expect(TRANSITIONS[s]).toEqual([]);
    }
  });
});
