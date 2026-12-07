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

/** Where each cent of a booking goes when it ends. toCard + toCredit + platformFee + toCreator = paid. */
export type TSettlement = {
  toCardCents: number; // refund to the original payment method
  toCreditCents: number; // Makora credit to the client
  platformFeeCents: number;
  toCreatorCents: number;
};

export type TPaid = { cardCents: number; creditCents: number };

/**
 * Give `clientBackCents` back to the client (card first, rest as credit, or all as credit),
 * then split what is left between Makora and the creator with the normal fee.
 */
export function settle(paid: TPaid, clientBackCents: number, feeRate: number, allAsCredit = false): TSettlement {
  const total = paid.cardCents + paid.creditCents;
  if (!Number.isInteger(clientBackCents) || clientBackCents < 0 || clientBackCents > total) {
    throw new Error(`Bad refund amount ${clientBackCents} for ${total}`);
  }
  const toCardCents = allAsCredit ? 0 : Math.min(clientBackCents, paid.cardCents);
  const toCreditCents = clientBackCents - toCardCents;
  const { platformFeeCents, creatorCents } = splitPrice(total - clientBackCents, feeRate);
  return { toCardCents, toCreditCents, platformFeeCents, toCreatorCents: creatorCents };
}

export type TCancelRates = {
  feeRate: number; // PLATFORM_FEE_RATE
  lateRefundRate: number; // CANCEL_LATE_REFUND_RATE
  creditServiceRate: number; // CANCEL_CREDIT_SERVICE_RATE
};

/** R5 cancellation table. `paid` is what was actually taken (card only counts once captured). */
export function quoteCancellation(tier: TCancelTier, paid: TPaid, rates: TCancelRates): TSettlement {
  const total = paid.cardCents + paid.creditCents;
  switch (tier) {
    case 'BEFORE_ACCEPT':
    case 'CREATOR_CANCEL':
    case 'NO_SHOW':
      return { toCardCents: paid.cardCents, toCreditCents: paid.creditCents, platformFeeCents: 0, toCreatorCents: 0 };
    case 'EARLY': {
      // Whole amount back as Makora credit, minus the service charge. Creator gets nothing.
      const service = pct(total, rates.creditServiceRate);
      return { toCardCents: 0, toCreditCents: total - service, platformFeeCents: service, toCreatorCents: 0 };
    }
    case 'LATE':
      // e.g. $60: client $30 back, creator $27, Makora $3 (fee from the creator's half).
      return settle(paid, pct(total, rates.lateRefundRate), rates.feeRate);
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
