import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { BUSINESS_RULE_DEFAULTS } from '../../lib/businessRuleKeys';
import { prisma } from '../../lib/prisma';
import { isEarningsGoalRule } from './admin.earningsRules';
import { isStudioRule } from './admin.studioRules';

// Same limits as the admin Business rules page (rulesMeta.ts). Money is in cents, a rate is a share (0.3 = 30%).
// The earnings goal and Makora Studio rules have their own files.
type Kind = 'whole' | 'decimal' | 'cents' | 'rate';
type Limit = { label: string; min: number; max: number; unit: string; kind: Kind };
const whole = (label: string, min: number, max: number, unit = ''): Limit => ({ label, min, max, unit, kind: 'whole' });
const cents = (label: string, min: number, max: number): Limit => ({ label, min, max, unit: '', kind: 'cents' });
const rate = (label: string, max: number): Limit => ({ label, min: 0, max, unit: '', kind: 'rate' });
const minutes = (label: string, min = 1): Limit => whole(label, min, 10080, 'minutes');

const LIMITS: Record<string, Limit> = {
  // Booking requests
  REQUEST_WINDOW_NOW_MIN: minutes('Time to answer a Now request'),
  REQUEST_WINDOW_UNDER_6H_MIN: minutes('Time to answer when it starts in under 6 hours'),
  REQUEST_WINDOW_6_24H_MIN: minutes('Time to answer when it starts in 6 to 24 hours'),
  REQUEST_WINDOW_1_3D_MIN: minutes('Time to answer when it starts in 1 to 3 days'),
  REQUEST_WINDOW_OVER_3D_MIN: minutes('Time to answer when it starts in over 3 days'),
  REQUEST_CLOSE_BEFORE_START_MIN: minutes('Close before the start'),
  REQUEST_MIN_LEAD_MIN: minutes('Earliest start'),
  REQUEST_ASK_MAX: whole('Creators asked at once', 1, 5),
  REQUEST_SUGGEST_AFTER_MIN: minutes('Time before suggesting another creator'),
  AVAILABLE_NOW_MAX_MIN: minutes('Available now', 480),
  NOW_IGNORED_LIMIT: whole('Missed Now requests in a row', 1, 20),

  // Money
  PLATFORM_FEE_RATE: rate('Makora fee on bookings', 0.3),
  TIP_FEE_RATE: rate('Makora fee on tips', 0.3),
  MIN_OFFER_PRICE_CENTS: cents('Lowest offer price', 100, 50000),
  MAX_OFFER_PRICE_CENTS: cents('Highest offer price', 1500, 1000000),
  CUSTOM_OFFERS_MAX_ACTIVE: whole('Active custom offers', 1, 20),
  CANCEL_FREE_WINDOW_HOURS: whole('Free cancellation', 0, 168, 'hours'),
  CANCEL_LATE_REFUND_RATE: rate('Refund for a late cancellation', 1),
  CANCEL_CREDIT_SERVICE_RATE: rate('Service fee on refunds as credit', 0.5),
  AUTO_RELEASE_HOURS: whole('Auto-release', 24, 168, 'hours'),
  AUTO_RELEASE_REMINDER_HOURS: whole('Auto-release reminder', 1, 167, 'hours'),
  PAYOUT_DELAY_HOURS: whole('Payout delay', 0, 168, 'hours'),
  REFERRAL_DISCOUNT_CENTS: cents('Referral discount', 0, 50000),
  REFERRAL_MIN_BOOKING_CENTS: cents('Referral minimum booking', 0, 1000000),
  INVITE_CREDIT_CENTS: cents('Invite credit', 0, 10000),
  INVITE_NEW_USER_DAYS: whole('Age of an account that can use an invite code', 1, 365, 'days'),
  CREDIT_EXPIRY_DAYS: whole('Makora credit expiry', 30, 1825, 'days'),
  CREDIT_EXPIRY_REMINDER_DAYS: whole('Credit expiry reminder', 1, 90, 'days'),

  // Delivery and check-in
  CHANGE_ROUNDS_MAX: whole('Change requests per booking', 0, 10),
  DELIVERY_DUE_DAYS: whole('First delivery due', 1, 60, 'days'),
  DELIVERY_REFUND_GRACE_DAYS: whole('Time before an undelivered booking is refunded', 0, 60, 'days'),
  DELIVERY_EXTENSION_MAX: whole('Extensions a creator can ask for', 0, 10),
  DELIVERY_EXTENSION_MAX_DAYS: whole('Length of one extension', 1, 30, 'days'),
  DELIVERY_MORE_TIME_MAX: whole('Times a client can give more time', 0, 10),
  DELIVERY_DUE_REMINDER_HOURS: whole('Delivery due reminder', 1, 168, 'hours'),
  CHECKIN_MAX_ATTEMPTS: whole('Check-in code tries', 1, 10),
  NO_SHOW_GRACE_MINUTES: whole('Time before a creator no-show', 5, 240, 'minutes'),
  CLIENT_NO_SHOW_MINUTES: whole('Time before a client no-show', 5, 240, 'minutes'),
  CHECKIN_OPEN_BEFORE_MIN: whole('Check-in opening', 5, 1440, 'minutes'),
  ON_THE_WAY_OPEN_BEFORE_MIN: whole('On my way opening', 5, 1440, 'minutes'),
  CALL_OPEN_BEFORE_MIN: whole('Call opening', 0, 120, 'minutes'),
  CALL_GRACE_AFTER_MIN: whole('Time a call stays open after the end', 0, 120, 'minutes'),

  // Search, portfolio and Plus
  FREE_MAX_RADIUS_MI: whole('Free search radius', 1, 500, 'miles'),
  PLUS_MAX_RADIUS_MI: whole('Plus search radius', 0, 5000, 'miles'),
  DEFAULT_RADIUS_MI: whole('Default search radius', 1, 500, 'miles'),
  TEASER_MAX_COUNT: whole('Locked profiles shown to free users', 0, 50),
  FREE_PORTFOLIO_LIMIT: whole('Portfolio items for free creators', 1, 100),
  CREATOR_MIN_PORTFOLIO: whole('Portfolio items needed for review', 1, 20),
  CREATOR_REAPPLY_DAYS: whole('Wait before applying again', 0, 365, 'days'),
  PLUS_TRIAL_DAYS: whole('Plus free trial', 0, 30, 'days'),
  PLUS_TRIAL_REMINDER_HOURS: whole('Trial ending reminder', 1, 72, 'hours'),
  AGENCY_PLUS_DAYS: whole('Free Plus with an agency code', 1, 1095, 'days'),
  COMP_PLUS_REMINDER_DAYS: whole('Free Plus ending reminder', 1, 90, 'days'),

  // Trust
  TRUSTED_MIN_BOOKINGS: whole('Completed bookings for Trusted', 1, 1000),
  TRUSTED_MIN_CLIENTS: whole('Different clients for Trusted', 1, 1000),
  TRUSTED_MIN_RATING: { label: 'Average rating for Trusted', min: 1, max: 5, unit: '', kind: 'decimal' },
  TRUSTED_MAX_CANCEL_RATE: rate('Most cancelled bookings for Trusted', 1),
  VIOLATIONS_PER_WARNING: whole('Blocked contact details per strike', 1, 20),

  // Meetups and workshops
  MEETUP_CHAT_OPEN_DAYS: whole('Meetup chat', 1, 90, 'days'),
  MEETUP_CAPACITY_MIN: whole('Smallest meetup', 2, 100, 'people'),
  MEETUP_CAPACITY_MAX: whole('Largest meetup', 2, 500, 'people'),
  MEETUP_REMINDER_HOURS: whole('Meetup reminder', 1, 72, 'hours'),
  MEETUP_FEE_PERCENT: whole('Makora fee on meetup seats', 0, 30, 'percent'),
  WORKSHOP_FEE_PERCENT: whole('Makora fee on workshop seats', 0, 30, 'percent'),
  WORKSHOP_SEATS_MAX: whole('Most seats in a workshop', 1, 1000),
  SEAT_HOLD_MINUTES: whole('Hold on an unpaid seat', 5, 1440, 'minutes'),
  SEAT_FULL_REFUND_HOURS: whole('Full seat refund', 0, 168, 'hours'),
  SEAT_LATE_REFUND_RATE: rate('Refund for a late seat cancellation', 1),

  // System and AI
  IDEMPOTENCY_TTL_HOURS: whole('Time repeat-request records are kept', 1, 168, 'hours'),
  AI_MONTHLY_BUDGET_CENTS: cents('AI spend limit per month', 0, 1000000),
  AI_ASSISTANT_DAILY_MESSAGES: whole('Assistant messages a day', 0, 500),
  AI_BIO_DAILY: whole('AI bio suggestions a day', 0, 100),
  AI_SEARCH_DAILY: whole('AI searches a day', 0, 500),
  AI_TRANSLATE_DAILY: whole('AI translations a day', 0, 1000),
};

const SWITCHES: Record<string, string> = {
  TRUSTED_REQUIRES_VERIFIED: 'ID check for Trusted',
  CREATOR_CODE_REQUIRED: 'Creator code needed',
  SIGNUP_AREA_LIMIT: 'The sign-up limit',
  CREATOR_AUTO_APPROVE: 'Auto-approve',
  REMOTE_SESSIONS_ENABLED: 'Remote sessions',
  CHAT_ATTACHMENTS_ENABLED: 'Photos and files in chats',
  AI_ENABLED: 'AI features',
  AI_SCREEN_PHOTOS: 'AI photo check',
  AI_SCREEN_MESSAGES: 'AI message check',
};

const bad = (message: string) => new AppError(httpStatus.BAD_REQUEST, message);
const has = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);
const hasRepeat = (list: unknown[]) => new Set(list).size !== list.length;

const PERKS = ['RADIUS_ANYWHERE', 'OTHER_CITIES', 'MESSAGE_BEFORE_BOOKING', 'VIEWER_NAMES', 'PRIVATE_BROWSING', 'ALL_PROFILE_STYLES', 'MEETUPS', 'FEATURED'];
const PLANS = ['WEEKLY', 'MONTHLY', 'ANNUAL'];
const STRIKE_STEPS = ['WARNING', 'TRUSTED_LOSS', 'REMOVAL']; // mildest first
const LIST_MAX = 10;

const radiusChips = (label: string, max: number) => (value: unknown) => {
  if (!Array.isArray(value) || !value.length || value.length > LIST_MAX) throw bad(`${label} must be a list of 1 to ${LIST_MAX} distances`);
  if (value.some((v) => !Number.isInteger(v) || v < 1 || v > max)) throw bad(`${label} must be whole numbers from 1 to ${max} miles`);
  if (hasRepeat(value)) throw bad(`${label} can't have the same distance twice`);
};

const appVersion = (label: string) => (value: unknown) => {
  if (typeof value !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value)) throw bad(`${label} must be a version like 1.2.0`);
};

/** Lists and text, each with its own shape. */
const SHAPES: Record<string, (value: unknown) => void> = {
  RADIUS_CHIPS_FREE_MI: radiusChips('Free radius choices', 500),
  RADIUS_CHIPS_PLUS_MI: radiusChips('Plus radius choices', 5000),
  PLUS_PERKS: (value) => {
    if (!Array.isArray(value) || !value.length) throw bad('Plus perks must be a list with at least one perk');
    if (value.some((v) => !PERKS.includes(v))) throw bad(`Plus perks can only be ${PERKS.join(', ')}`);
    if (hasRepeat(value)) throw bad("Plus perks can't have the same perk twice");
  },
  PLUS_PRICES: (value) => {
    const shape = `Plus prices must have ${PLANS.join(', ')} once each, with a plan and its cents`;
    if (!Array.isArray(value) || value.length !== PLANS.length) throw bad(shape);
    for (const row of value as unknown[]) {
      if (typeof row !== 'object' || row === null || Object.keys(row).sort().join() !== 'cents,plan') throw bad(shape);
    }
    const rows = value as { plan: unknown; cents: unknown }[];
    if (!PLANS.every((plan) => rows.some((r) => r.plan === plan))) throw bad(shape);
    if (rows.some((r) => !Number.isSafeInteger(r.cents) || (r.cents as number) <= 0)) throw bad('Each Plus price must be a whole number of cents above 0');
  },
  STRIKE_LADDER: (value) => {
    if (!Array.isArray(value) || !value.length || value.length > LIST_MAX) throw bad(`Strike steps must be a list of 1 to ${LIST_MAX} steps`);
    const levels = value.map((v) => STRIKE_STEPS.indexOf(v));
    if (levels.includes(-1)) throw bad(`Strike steps can only be ${STRIKE_STEPS.join(', ')}`);
    if (levels.some((l, i) => i > 0 && l < levels[i - 1])) throw bad("A strike step can't be milder than the one before it");
  },
  MIN_APP_VERSION_IOS: appVersion('Oldest iOS app'),
  MIN_APP_VERSION_ANDROID: appVersion('Oldest Android app'),
  // The admin page sends 911 as a number and 000 as text. Both are read as text.
  DEFAULT_EMERGENCY_NUMBER: (value) => {
    if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d{2,15}$/.test(String(value))) throw bad('The emergency number must be 2 to 15 digits');
  },
};

// [low, high, fits, message]: checked from both sides against the other value as it is saved now.
const notAbove = (low: number, high: number) => low <= high;
const PAIRS: [string, string, (low: number, high: number) => boolean, string][] = [
  ['AUTO_RELEASE_REMINDER_HOURS', 'AUTO_RELEASE_HOURS', (low, high) => low < high, 'The auto-release reminder must be fewer hours than auto-release'],
  ['MEETUP_CAPACITY_MIN', 'MEETUP_CAPACITY_MAX', notAbove, "Smallest meetup can't be more than the largest"],
  ['MIN_OFFER_PRICE_CENTS', 'MAX_OFFER_PRICE_CENTS', notAbove, "Lowest price can't be higher than the highest price"],
  ['CREATOR_MIN_PORTFOLIO', 'FREE_PORTFOLIO_LIMIT', notAbove, "Items needed for review can't be more than free creators can add"],
  // Plus 0 = no limit.
  ['FREE_MAX_RADIUS_MI', 'PLUS_MAX_RADIUS_MI', (low, high) => high === 0 || low <= high, "Free search radius can't be more than the Plus radius"],
];

function assertLimit(l: Limit, value: unknown): void {
  const anyNumber = l.kind === 'rate' || l.kind === 'decimal';
  if (typeof value !== 'number' || !Number.isFinite(value) || (!anyNumber && !Number.isInteger(value))) {
    throw bad(`${l.label} must be a ${anyNumber ? 'number' : `whole number${l.kind === 'cents' ? ' of cents' : ''}`}`);
  }
  if (value >= l.min && value <= l.max) return;
  if (l.kind === 'cents') throw bad(`${l.label} must be $${l.min / 100} to $${l.max / 100}`);
  if (l.kind === 'rate') throw bad(`${l.label} must be ${l.min} to ${l.max} (${l.min * 100}% to ${l.max * 100}%)`);
  throw bad(`${l.label} must be ${l.min} to ${l.max}${l.unit ? ` ${l.unit}` : ''}`);
}

async function assertPairs(key: string, value: number): Promise<void> {
  for (const [low, high, fits, message] of PAIRS) {
    if (key !== low && key !== high) continue;
    const otherKey = key === low ? high : low;
    const rows = await prisma.businessRule.findMany({ where: { key: { in: [otherKey] } } });
    const row = rows.find((r) => r.key === otherKey);
    const other: unknown = row ? row.value : BUSINESS_RULE_DEFAULTS[otherKey].value;
    if (typeof other !== 'number') continue;
    if (!(key === low ? fits(value, other) : fits(other, value))) throw bad(message);
  }
}

/** Throws 400 when a rule is unknown, has the wrong type or shape, or does not fit its limits or the rule it goes with. */
export async function assertBusinessRule(key: string, value: unknown): Promise<void> {
  if (!has(BUSINESS_RULE_DEFAULTS, key)) throw bad('Unknown rule');
  if (isEarningsGoalRule(key) || isStudioRule(key)) return; // checked in their own files
  if (has(SWITCHES, key)) {
    if (typeof value !== 'boolean') throw bad(`${SWITCHES[key]} must be true or false`);
    return;
  }
  if (has(SHAPES, key)) return SHAPES[key](value);
  // A rule added later without a check cannot be saved until it has one.
  if (!has(LIMITS, key)) throw bad('This rule has no limits yet, so it cannot be changed');
  assertLimit(LIMITS[key], value);
  await assertPairs(key, value as number);
}
