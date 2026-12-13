import { ruleNumber, ruleValue } from '../ruleNumber';

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const pct = (rate: number) => `${Math.round(rate * 100)}%`;

type PlusPrice = { plan: string; cents: number };

/**
 * Makora's rules in plain words, built from LIVE BusinessRule values, so the assistant and the
 * reply drafts follow the numbers the admin set today.
 */
export async function buildPolicyText(): Promise<string> {
  const [fee, ttl, freeHours, lateRefund, creditFee, autoRelease, payoutDelay, creditDays, trialDays, tipFee, seatHours, seatLate, minPrice] =
    await Promise.all([
      ruleNumber('PLATFORM_FEE_RATE'),
      ruleNumber('REQUEST_TTL_HOURS'),
      ruleNumber('CANCEL_FREE_WINDOW_HOURS'),
      ruleNumber('CANCEL_LATE_REFUND_RATE'),
      ruleNumber('CANCEL_CREDIT_SERVICE_RATE'),
      ruleNumber('AUTO_RELEASE_HOURS'),
      ruleNumber('PAYOUT_DELAY_HOURS'),
      ruleNumber('CREDIT_EXPIRY_DAYS'),
      ruleNumber('PLUS_TRIAL_DAYS'),
      ruleNumber('TIP_FEE_RATE'),
      ruleNumber('SEAT_FULL_REFUND_HOURS'),
      ruleNumber('SEAT_LATE_REFUND_RATE'),
      ruleNumber('MIN_OFFER_PRICE_CENTS'),
    ]);
  const prices = (await ruleValue<PlusPrice[]>('PLUS_PRICES')) ?? [];
  const priceText = Array.isArray(prices) && prices.length
    ? prices.map((p) => `${String(p.plan).toLowerCase()} ${usd(Number(p.cents))}`).join(', ')
    : 'see the Plus screen in the app';

  return [
    'MAKORA POLICY (current values)',
    'What Makora is: a marketplace where clients book local content creators. Three ways to book: "make it for me", "make it with me", "teach me".',
    `Booking flow: the client picks a creator and an offer, sends a request and pays; the card is held, not charged to the creator. The creator has ${ttl} hours to accept, or the request expires and the hold is released. After acceptance the exact meeting place is shared. On the day the creator checks in with a session code, delivers the content in the app, and the client confirms.`,
    `Fees: Makora keeps ${pct(fee)} of the booking price; the creator gets the rest. Tips go ${pct(1 - tipFee)} to the creator. The lowest offer price is ${usd(minPrice)}.`,
    `Cancellations by the client: free up to ${freeHours} hours before the start (full refund). Later than that, the client gets ${pct(lateRefund)} back. If a refund is taken as Makora credit instead of to the card, ${pct(creditFee)} is kept as a service fee. If the creator cancels, the client gets a full refund.`,
    `Makora credit expires ${creditDays} days after it is issued. Users get a reminder before it expires.`,
    `Payment release and payouts: after delivery the client has ${autoRelease} hours to confirm or report a problem; then the payment releases to the creator on its own. The transfer to the creator is sent ${payoutDelay} hours after release. Creators need a connected payout account to get paid.`,
    `Problems with a booking: the client can report a problem within ${autoRelease} hours of delivery. The Makora team reviews disputes and decides; the assistant cannot.`,
    `Paid meetups and workshops: full refund if a seat is cancelled at least ${seatHours} hours before the start; later, ${pct(seatLate)} back.`,
    `Makora Plus: subscription with a ${trialDays}-day free trial. Prices: ${priceText}. Plus adds a wider search radius, other cities, messaging before booking, seeing who viewed you, private browsing, all profile styles, meetups and being featured. It is billed and cancelled through the App Store or Google Play.`,
    'Safety: never share phone numbers, emails or social handles, and never pay outside the app. Contact details in messages are blocked. In an emergency, call local emergency services first.',
  ].join('\n');
}
