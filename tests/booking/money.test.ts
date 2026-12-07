import { describe, expect, it } from 'vitest';
import { clientCancelTier, pct, quoteCancellation, settle, splitPrice, TSettlement } from '../../src/modules/Booking/booking.money';
import { bookingBalance } from '../../src/modules/Payment/payment.ledger';

const rates = { feeRate: 0.1, lateRefundRate: 0.5, creditServiceRate: 0.1 };
const sum = (s: TSettlement) => s.toCardCents + s.toCreditCents + s.platformFeeCents + s.toCreatorCents;

describe('pct (half-up integer cents)', () => {
  it('rounds half up', () => {
    expect(pct(6000, 0.1)).toBe(600);
    expect(pct(1505, 0.1)).toBe(151); // 150.5 -> 151
    expect(pct(1504, 0.1)).toBe(150); // 150.4 -> 150
    expect(pct(1, 0.5)).toBe(1); // 0.5 -> 1
    expect(pct(0, 0.1)).toBe(0);
  });
  it('rejects non-integer or negative cents and bad rates', () => {
    expect(() => pct(10.5, 0.1)).toThrow();
    expect(() => pct(-1, 0.1)).toThrow();
    expect(() => pct(100, 1.5)).toThrow();
  });
  it('has no float drift on awkward rates', () => {
    expect(pct(100, 0.07)).toBe(7);
    expect(pct(1999, 0.15)).toBe(300); // 299.85 -> 300
  });
});

describe('splitPrice', () => {
  it('fee + creator = price for every price 1..20000', () => {
    for (let p = 1; p <= 20_000; p += 7) {
      const s = splitPrice(p, 0.1);
      expect(s.platformFeeCents + s.creatorCents).toBe(p);
      expect(Number.isInteger(s.platformFeeCents)).toBe(true);
    }
  });
  it('$60 -> $6 fee, $54 creator', () => {
    expect(splitPrice(6000, 0.1)).toEqual({ platformFeeCents: 600, creatorCents: 5400 });
  });
});

describe('quoteCancellation (R5)', () => {
  const paid = { cardCents: 6000, creditCents: 0 };

  it('before accept: full refund to card, nothing kept', () => {
    expect(quoteCancellation('BEFORE_ACCEPT', paid, rates)).toEqual({ toCardCents: 6000, toCreditCents: 0, platformFeeCents: 0, toCreatorCents: 0 });
  });
  it('>= 48h: Makora credit minus 10% service charge, creator 0', () => {
    expect(quoteCancellation('EARLY', paid, rates)).toEqual({ toCardCents: 0, toCreditCents: 5400, platformFeeCents: 600, toCreatorCents: 0 });
  });
  it('< 48h: $60 -> client $30, creator $27, Makora $3', () => {
    expect(quoteCancellation('LATE', paid, rates)).toEqual({ toCardCents: 3000, toCreditCents: 0, platformFeeCents: 300, toCreatorCents: 2700 });
  });
  it('creator cancel / no-show: full refund', () => {
    for (const t of ['CREATOR_CANCEL', 'NO_SHOW'] as const) {
      expect(quoteCancellation(t, paid, rates)).toEqual({ toCardCents: 6000, toCreditCents: 0, platformFeeCents: 0, toCreatorCents: 0 });
    }
  });
  it('odd cents: late cancel of $15.01', () => {
    // refund 750.5 -> 751 (client-favourable), keep 750, fee 75, creator 675
    expect(quoteCancellation('LATE', { cardCents: 1501, creditCents: 0 }, rates)).toEqual({
      toCardCents: 751, toCreditCents: 0, platformFeeCents: 75, toCreatorCents: 675,
    });
  });
  it('odd cents: early cancel of $19.99', () => {
    // service 199.9 -> 200, credit 1799
    expect(quoteCancellation('EARLY', { cardCents: 1999, creditCents: 0 }, rates)).toEqual({
      toCardCents: 0, toCreditCents: 1799, platformFeeCents: 200, toCreatorCents: 0,
    });
  });
  it('part paid with credit: card refunded first, rest as credit', () => {
    const s = quoteCancellation('LATE', { cardCents: 1000, creditCents: 5000 }, rates);
    expect(s).toEqual({ toCardCents: 1000, toCreditCents: 2000, platformFeeCents: 300, toCreatorCents: 2700 });
    expect(quoteCancellation('CREATOR_CANCEL', { cardCents: 1000, creditCents: 5000 }, rates)).toEqual({
      toCardCents: 1000, toCreditCents: 5000, platformFeeCents: 0, toCreatorCents: 0,
    });
  });
  it('every tier sums to what was paid, for many prices and mixes', () => {
    for (let p = 1500; p <= 30_000; p += 137) {
      for (const credit of [0, 1, Math.floor(p / 3), p]) {
        const paidMix = { cardCents: p - credit, creditCents: credit };
        for (const t of ['BEFORE_ACCEPT', 'EARLY', 'LATE', 'CREATOR_CANCEL', 'NO_SHOW'] as const) {
          const s = quoteCancellation(t, paidMix, rates);
          expect(sum(s)).toBe(p);
          expect(s.toCardCents).toBeLessThanOrEqual(paidMix.cardCents);
          Object.values(s).forEach((v) => expect(Number.isInteger(v) && v >= 0).toBe(true));
        }
      }
    }
  });
});

describe('settle (admin partial refund)', () => {
  it('refund $20 of $60: creator gets 90% of the rest', () => {
    expect(settle({ cardCents: 6000, creditCents: 0 }, 2000, 0.1)).toEqual({
      toCardCents: 2000, toCreditCents: 0, platformFeeCents: 400, toCreatorCents: 3600,
    });
  });
  it('as credit', () => {
    expect(settle({ cardCents: 6000, creditCents: 0 }, 6000, 0.1, true).toCreditCents).toBe(6000);
  });
  it('rejects refunds larger than paid', () => {
    expect(() => settle({ cardCents: 100, creditCents: 0 }, 101, 0.1)).toThrow();
  });
});

describe('clientCancelTier', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  it('picks the tier by status and hours left', () => {
    expect(clientCancelTier('REQUESTED', now, now, 48)).toBe('BEFORE_ACCEPT');
    expect(clientCancelTier('ACCEPTED', new Date('2026-12-03T12:00:00Z'), now, 48)).toBe('EARLY'); // exactly 48h
    expect(clientCancelTier('ACCEPTED', new Date('2026-12-03T11:59:59Z'), now, 48)).toBe('LATE');
  });
});

describe('bookingBalance', () => {
  it('in = charge + credit spend, out = refund + credit + fee + transfer; memo lines ignored', () => {
    const b = bookingBalance([
      { kind: 'CHARGE', amountCents: 5000 },
      { kind: 'CREDIT_SPEND', amountCents: 1000 },
      { kind: 'HOLD', amountCents: 6000 },
      { kind: 'REFUND', amountCents: 3000 },
      { kind: 'PLATFORM_FEE', amountCents: 300 },
      { kind: 'TRANSFER', amountCents: 2700 },
    ]);
    expect(b).toEqual({ inCents: 6000, outCents: 6000, balanced: true });
  });
});
