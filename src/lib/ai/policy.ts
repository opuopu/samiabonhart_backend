import { fmtMinutes } from '../duration';
import { AVAILABLE_NOW_FLOOR_MIN } from '../../modules/CreatorProfile/creatorProfile.constant';
import { ruleBool, ruleNumber, ruleValue } from '../ruleNumber';

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const pct = (rate: number) => `${Math.round(rate * 100)}%`;

type PlusPrice = { plan: string; cents: number };

/**
 * Makora's rules in plain words, built from LIVE BusinessRule values, so the assistant and the
 * reply drafts follow the numbers the admin set today.
 */
export async function buildPolicyText(): Promise<string> {
  const [fee, freeHours, lateRefund, creditFee, autoRelease, payoutDelay, creditDays, trialDays, tipFee, seatHours, seatLate, minPrice] =
    await Promise.all([
      ruleNumber('PLATFORM_FEE_RATE'),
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
  const [winNow, win6, win24, win3d, winLong, closeBefore, minLead, askMax, availableMax, ignoredLimit] = await Promise.all([
    ruleNumber('REQUEST_WINDOW_NOW_MIN'),
    ruleNumber('REQUEST_WINDOW_UNDER_6H_MIN'),
    ruleNumber('REQUEST_WINDOW_6_24H_MIN'),
    ruleNumber('REQUEST_WINDOW_1_3D_MIN'),
    ruleNumber('REQUEST_WINDOW_OVER_3D_MIN'),
    ruleNumber('REQUEST_CLOSE_BEFORE_START_MIN'),
    ruleNumber('REQUEST_MIN_LEAD_MIN'),
    ruleNumber('REQUEST_ASK_MAX'),
    ruleNumber('AVAILABLE_NOW_MAX_MIN'),
    ruleNumber('NOW_IGNORED_LIMIT'),
  ]);
  const studio = (await ruleBool('STUDIO_ENABLED'))
    ? [
        `Makora Studio: a separate plan for creators who also have clients of their own. It includes everything in Makora Plus and adds client records, projects, a calendar, a booking link, invoices with card payment, contracts to sign online, private files and an earnings overview. Creators open and manage it in the app under Studio. The price is on the Studio screen; it is billed and cancelled through the App Store or Google Play. After it ends, everything stays readable, and clients can still pay and sign what was sent. People a creator met on Makora are booked and paid in Makora, not with a Studio invoice, contract or deposit.`,
      ]
    : [];
  const prices = (await ruleValue<PlusPrice[]>('PLUS_PRICES')) ?? [];
  const priceText = Array.isArray(prices) && prices.length
    ? prices.map((p) => `${String(p.plan).toLowerCase()} ${usd(Number(p.cents))}`).join(', ')
    : 'see the Plus screen in the app';

  return [
    'MAKORA POLICY (current values)',
    'What Makora is: a marketplace where clients book local content creators. Three ways to book: "make it for me", "make it with me", "teach me".',
    `Booking flow: the client picks a creator and an offer, sends a request; the full price is held on the card, not charged. The card is charged only when the creator accepts. If the creator declines or does not answer in time, the hold is released and the client is not charged. After acceptance the exact meeting place is shared. On the day the creator checks in with a check-in code, delivers the content in the app, and the client confirms.`,
    `Time to answer a request (shown on the request): ${fmtMinutes(winNow)} for a "Now" request; ${fmtMinutes(win6)} if the session starts in under 6 hours; ${fmtMinutes(win24)} for 6 to 24 hours; ${fmtMinutes(win3d)} for over 24 hours up to 3 days; ${fmtMinutes(winLong)} for over 3 days. A scheduled request always closes at least ${fmtMinutes(closeBefore)} before the start, and the start must be at least ${fmtMinutes(minLead)} away.`,
    `Now requests: only creators who are "Available now" can be asked. The client can ask up to ${askMax} creators at once, with one card hold each. The first to accept gets the booking; the other requests close, their holds are released and nothing is charged for them. Expired or taken requests do not count against a creator.`,
    `"Available now" turns off by itself after ${fmtMinutes(Math.max(AVAILABLE_NOW_FLOOR_MIN, availableMax))} or after ${ignoredLimit} missed Now requests in a row. It pauses during a Now job and comes back when that job ends. A booking for later does not change it.`,
    `Fees: Makora keeps ${pct(fee)} of the booking price; the creator gets the rest. Tips go ${pct(1 - tipFee)} to the creator. The lowest offer price is ${usd(minPrice)}.`,
    `Cancellations by the client: ${freeHours} hours or more before the start, the client gets Makora credit for the amount minus a ${pct(creditFee)} service charge. Later than that, the client gets ${pct(lateRefund)} back. If the creator cancels or does not show up, the client gets a full refund. If the client does not show up or does not give the check-in code in time, the creator can mark a no-show: no refund, and the creator is paid in full less the ${pct(fee)} fee.`,
    `Makora credit expires ${creditDays} days after it is issued. Users get a reminder before it expires.`,
    `Payment release and payouts: after delivery the client has ${autoRelease} hours to confirm or report a problem; then the payment releases to the creator on its own. The transfer to the creator is sent ${payoutDelay} hours after release. Creators need a connected payout account to get paid.`,
    `Problems with a booking: the client can report a problem within ${autoRelease} hours of delivery. The Makora team reviews disputes and decides; the assistant cannot.`,
    `Paid meetups and workshops: full refund if a seat is cancelled at least ${seatHours} hours before the start; later, ${pct(seatLate)} back.`,
    `Makora Plus: subscription with a ${trialDays}-day free trial. Prices: ${priceText}. Plus adds a wider search radius, other cities, messaging before booking, seeing who viewed you, private browsing, all profile styles, meetups and being featured. It is billed and cancelled through the App Store or Google Play.`,
    ...studio,
    'Safety, for people who met on Makora: never share phone numbers, emails or social handles, and never pay outside the app. Contact details in messages are blocked. In an emergency, call local emergency services first.',
  ].join('\n');
}
