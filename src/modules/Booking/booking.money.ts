// Pure money maths. All amounts are integer cents. Every result sums back to the price.

/** cents * rate, rounded half up to a whole cent. Rate is a fraction (0.1 = 10%). */
export function pct(cents: number, rate: number): number {
  if (!Number.isInteger(cents) || cents < 0) throw new Error(`Bad cents value: ${cents}`);
  if (!(rate >= 0 && rate <= 1)) throw new Error(`Bad rate: ${rate}`);
  const bps = Math.round(rate * 10_000);
  return Math.floor((cents * bps + 5_000) / 10_000);
}

/** Price split on release: fee + creator = price. */
export function splitPrice(priceCents: number, feeRate: number) {
  const platformFeeCents = pct(priceCents, feeRate);
  return { platformFeeCents, creatorCents: priceCents - platformFeeCents };
}

export type TCancelTier = 'BEFORE_ACCEPT' | 'EARLY' | 'LATE' | 'CREATOR_CANCEL' | 'NO_SHOW';

/** Where each cent of a booking goes when it ends. All parts together = paid, the discounts included. */
export type TSettlement = {
  toCardCents: number; // refund to the original payment method
  toCreditCents: number; // Makora credit to the client
  platformFeeCents: number;
  toCreatorCents: number;
  /** Referral discount that goes back to Makora, never to the client (ADR-0021). Left out when there is none. */
  referralReturnCents?: number;
  /** The same for a promo code discount. */
  promoReturnCents?: number;
};

/** What covers the price. `discountCents` is the referral discount and `promoCents` the promo code: Makora paid them, not the client. */
export type TPaid = { cardCents: number; creditCents: number; discountCents?: number; promoCents?: number };

export const totalPaid = (p: TPaid) => p.cardCents + p.creditCents + (p.discountCents ?? 0) + (p.promoCents ?? 0);

/** What the client paid themselves: the price less the discounts. */
const paidByClient = (p: TPaid) => p.cardCents + p.creditCents;

/**
 * The client's part of money that comes back under a cancel rule: back * paidByClient / price, rounded half up.
 * Without a discount it is all of it. What is left out is back * discount / price, so never more than the discount.
 */
function clientShare(paid: TPaid, backCents: number): number {
  const total = totalPaid(paid);
  return total === 0 ? 0 : Math.floor((2 * backCents * paidByClient(paid) + total) / (2 * total));
}

/**
 * `backCents` is what comes back as if there were no discount; `kept` is the rest of the price. The client gets
 * `clientCents` of it, card first and then credit (or all as credit), and Makora gets its discount back with the rest.
 */
function payBack(
  paid: TPaid, backCents: number, clientCents: number, kept: { platformFeeCents: number; toCreatorCents: number }, allAsCredit = false,
): TSettlement {
  const toCardCents = allAsCredit ? 0 : Math.min(clientCents, paid.cardCents);
  // The two discounts are never on one booking; if they were, the referral part would go back first.
  const referralReturnCents = Math.min(backCents - clientCents, paid.discountCents ?? 0);
  const promoReturnCents = backCents - clientCents - referralReturnCents;
  return {
    toCardCents, toCreditCents: clientCents - toCardCents, ...kept,
    ...(referralReturnCents > 0 ? { referralReturnCents } : {}), ...(promoReturnCents > 0 ? { promoReturnCents } : {}),
  };
}

/** The part of the price that stays, split with the normal fee. */
function keptSplit(keptCents: number, feeRate: number) {
  const { platformFeeCents, creatorCents } = splitPrice(keptCents, feeRate);
  return { platformFeeCents, toCreatorCents: creatorCents };
}

/**
 * Dispute: the client gets exactly `refundCents`, at most what they paid themselves. The creator and the fee
 * come from the rest of the full price, as without a discount. A full refund is the whole price here.
 */
export function settle(paid: TPaid, refundCents: number, feeRate: number, allAsCredit = false): TSettlement {
  const total = totalPaid(paid);
  if (!Number.isInteger(refundCents) || refundCents < 0 || refundCents > total) {
    throw new Error(`Bad refund amount ${refundCents} for ${total}`);
  }
  return payBack(paid, refundCents, Math.min(refundCents, paidByClient(paid)), keptSplit(total - refundCents, feeRate), allAsCredit);
}

export type TCancelRates = {
  feeRate: number; // PLATFORM_FEE_RATE
  lateRefundRate: number; // CANCEL_LATE_REFUND_RATE
  creditServiceRate: number; // CANCEL_CREDIT_SERVICE_RATE
};

/** R5 cancellation table. `paid` is what was actually taken (card only counts once captured). */
export function quoteCancellation(tier: TCancelTier, paid: TPaid, rates: TCancelRates): TSettlement {
  const total = totalPaid(paid);
  switch (tier) {
    case 'BEFORE_ACCEPT':
    case 'CREATOR_CANCEL':
    case 'NO_SHOW':
      return payBack(paid, total, paidByClient(paid), { platformFeeCents: 0, toCreatorCents: 0 });
    case 'EARLY': {
      // Whole amount back as Makora credit, minus the service charge. Creator gets nothing.
      const service = pct(total, rates.creditServiceRate);
      return payBack(paid, total - service, clientShare(paid, total - service), { platformFeeCents: service, toCreatorCents: 0 }, true);
    }
    case 'LATE': {
      // e.g. $60: client $30 back, creator $27, Makora $3 (fee from the creator's half). With $10 off: client $25, $5 back to Makora.
      const back = pct(total, rates.lateRefundRate);
      return payBack(paid, back, clientShare(paid, back), keptSplit(total - back, rates.feeRate));
    }
    default:
      throw new Error(`Unknown tier ${tier as string}`);
  }
}

/** Which client-cancel tier applies right now. */
export function clientCancelTier(
  status: string,
  startsAt: Date,
  now: Date,
  freeWindowHours: number,
): 'BEFORE_ACCEPT' | 'EARLY' | 'LATE' {
  if (status === 'REQUESTED') return 'BEFORE_ACCEPT';
  const hoursLeft = (startsAt.getTime() - now.getTime()) / 3_600_000;
  return hoursLeft >= freeWindowHours ? 'EARLY' : 'LATE';
}
