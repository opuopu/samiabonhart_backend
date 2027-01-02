import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  businessRule: { findMany: vi.fn(), upsert: vi.fn() },
  auditLog: { create: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));

import { BUSINESS_RULE_DEFAULTS } from '../src/lib/businessRuleKeys';
import { assertBusinessRule } from '../src/modules/Admin/admin.ruleChecks';
import { AdminService } from '../src/modules/Admin/admin.service';
import { StudioValidation } from '../src/modules/Studio/studio.validation';

// Key, lowest and highest value, as the admin Business rules page has them (rates as they are stored).
const LIMITS: [string, number, number][] = [
  ['REQUEST_WINDOW_NOW_MIN', 1, 10080], ['REQUEST_WINDOW_UNDER_6H_MIN', 1, 10080], ['REQUEST_WINDOW_6_24H_MIN', 1, 10080],
  ['REQUEST_WINDOW_1_3D_MIN', 1, 10080], ['REQUEST_WINDOW_OVER_3D_MIN', 1, 10080], ['REQUEST_CLOSE_BEFORE_START_MIN', 1, 10080],
  ['REQUEST_MIN_LEAD_MIN', 1, 10080], ['REQUEST_ASK_MAX', 1, 5], ['REQUEST_SUGGEST_AFTER_MIN', 1, 10080], ['AVAILABLE_NOW_MAX_MIN', 480, 10080],
  ['NOW_IGNORED_LIMIT', 1, 20], ['MIN_OFFER_PRICE_CENTS', 100, 50000], ['MAX_OFFER_PRICE_CENTS', 1500, 1000000], ['CUSTOM_OFFERS_MAX_ACTIVE', 1, 20],
  ['REFERRAL_DISCOUNT_CENTS', 0, 50000], ['REFERRAL_MIN_BOOKING_CENTS', 0, 1000000], ['PLATFORM_FEE_RATE', 0, 0.3],
  ['CANCEL_FREE_WINDOW_HOURS', 0, 168], ['CANCEL_LATE_REFUND_RATE', 0, 1], ['CANCEL_CREDIT_SERVICE_RATE', 0, 0.5], ['TIP_FEE_RATE', 0, 0.3],
  ['AUTO_RELEASE_HOURS', 24, 168], ['AUTO_RELEASE_REMINDER_HOURS', 1, 167], ['PAYOUT_DELAY_HOURS', 0, 168], ['CHANGE_ROUNDS_MAX', 0, 10],
  ['DELIVERY_DUE_DAYS', 1, 60], ['DELIVERY_REFUND_GRACE_DAYS', 0, 60], ['DELIVERY_EXTENSION_MAX', 0, 10], ['DELIVERY_EXTENSION_MAX_DAYS', 1, 30],
  ['DELIVERY_MORE_TIME_MAX', 0, 10], ['DELIVERY_DUE_REMINDER_HOURS', 1, 168], ['CHECKIN_MAX_ATTEMPTS', 1, 10], ['NO_SHOW_GRACE_MINUTES', 5, 240],
  ['CLIENT_NO_SHOW_MINUTES', 5, 240], ['CHECKIN_OPEN_BEFORE_MIN', 5, 1440], ['ON_THE_WAY_OPEN_BEFORE_MIN', 5, 1440], ['CALL_OPEN_BEFORE_MIN', 0, 120],
  ['CALL_GRACE_AFTER_MIN', 0, 120], ['FREE_MAX_RADIUS_MI', 1, 500], ['PLUS_MAX_RADIUS_MI', 0, 5000], ['DEFAULT_RADIUS_MI', 1, 500],
  ['TEASER_MAX_COUNT', 0, 50], ['FREE_PORTFOLIO_LIMIT', 1, 100], ['CREATOR_MIN_PORTFOLIO', 1, 20], ['PLUS_TRIAL_DAYS', 0, 30],
  ['PLUS_TRIAL_REMINDER_HOURS', 1, 72], ['AGENCY_PLUS_DAYS', 1, 1095], ['COMP_PLUS_REMINDER_DAYS', 1, 90], ['CREDIT_EXPIRY_DAYS', 30, 1825],
  ['CREDIT_EXPIRY_REMINDER_DAYS', 1, 90], ['INVITE_CREDIT_CENTS', 0, 10000], ['INVITE_NEW_USER_DAYS', 1, 365], ['CREATOR_REAPPLY_DAYS', 0, 365],
  ['TRUSTED_MIN_BOOKINGS', 1, 1000], ['TRUSTED_MIN_CLIENTS', 1, 1000], ['TRUSTED_MIN_RATING', 1, 5], ['TRUSTED_MAX_CANCEL_RATE', 0, 1],
  ['VIOLATIONS_PER_WARNING', 1, 20], ['MEETUP_CHAT_OPEN_DAYS', 1, 90], ['MEETUP_CAPACITY_MIN', 2, 100], ['MEETUP_CAPACITY_MAX', 2, 500],
  ['MEETUP_REMINDER_HOURS', 1, 72], ['MEETUP_FEE_PERCENT', 0, 30], ['WORKSHOP_FEE_PERCENT', 0, 30], ['WORKSHOP_SEATS_MAX', 1, 1000],
  ['SEAT_HOLD_MINUTES', 5, 1440], ['SEAT_FULL_REFUND_HOURS', 0, 168], ['SEAT_LATE_REFUND_RATE', 0, 1], ['IDEMPOTENCY_TTL_HOURS', 1, 168],
  ['AI_MONTHLY_BUDGET_CENTS', 0, 1000000], ['AI_ASSISTANT_DAILY_MESSAGES', 0, 500], ['AI_BIO_DAILY', 0, 100], ['AI_SEARCH_DAILY', 0, 500],
  ['AI_TRANSLATE_DAILY', 0, 1000], ['EARNINGS_GOAL_BOOKINGS_DEFAULT', 0, 30], ['EARNINGS_GOAL_RATE_DEFAULT_CENTS', 1500, 50000],
  ['EARNINGS_GOAL_RATE_MAX_CENTS', 1500, 1000000], ['EARNINGS_GOAL_BOOKINGS_MAX', 1, 100], ['STUDIO_INVOICE_FEE_RATE', 0, 0.3],
  ['STUDIO_CARD_FEE_RATE', 0, 0.1], ['STUDIO_CARD_FEE_FIXED_CENTS', 0, 500], ['STUDIO_STORAGE_GB', 1, 1000], ['STUDIO_CONTRACT_EXPIRY_DAYS', 1, 365],
  ['STUDIO_REQUEST_EXPIRY_HOURS', 1, 336], ['STUDIO_FILE_KEEP_DAYS', 1, 30], ['STUDIO_GRACE_DAYS', 0, 60], ['STUDIO_RECORD_KEEP_YEARS', 7, 30],
];
const ANY_NUMBER = (key: string) => key.endsWith('_RATE') || key === 'TRUSTED_MIN_RATING';
// The rule on the other side of a pair, out of the way.
const WIDE = {
  AUTO_RELEASE_REMINDER_HOURS: 1, AUTO_RELEASE_HOURS: 168, MEETUP_CAPACITY_MIN: 2, MEETUP_CAPACITY_MAX: 500,
  MIN_OFFER_PRICE_CENTS: 100, MAX_OFFER_PRICE_CENTS: 1000000, CREATOR_MIN_PORTFOLIO: 1, FREE_PORTFOLIO_LIMIT: 100,
  FREE_MAX_RADIUS_MI: 1, PLUS_MAX_RADIUS_MI: 0, EARNINGS_GOAL_BOOKINGS_DEFAULT: 0, EARNINGS_GOAL_BOOKINGS_MAX: 100,
  EARNINGS_GOAL_RATE_DEFAULT_CENTS: 1500, EARNINGS_GOAL_RATE_MAX_CENTS: 1000000,
};

let saved: Record<string, unknown> = {};
const set = (key: string, value: unknown) => AdminService.setRule('a1', key, value);
const accepted = (key: string, value: unknown) => expect(set(key, value), `${key} ${JSON.stringify(value)}`).resolves.toMatchObject({ key, value });
const refused = async (key: string, value: unknown, message: string | RegExp = /./) => {
  db.businessRule.upsert.mockClear();
  await expect(set(key, value), `${key} ${JSON.stringify(value)}`).rejects.toMatchObject({
    statusCode: 400, message: typeof message === 'string' ? message : expect.stringMatching(message),
  });
  expect(db.businessRule.upsert).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  saved = {};
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.businessRule.findMany.mockImplementation(async () => Object.entries(saved).map(([key, value]) => ({ key, value })));
  db.businessRule.upsert.mockImplementation(async ({ where, create }: any) => ({ key: where.key, value: create.value }));
});

describe('business rule checks', () => {
  it('every default can be saved', async () => {
    for (const [key, { value }] of Object.entries(BUSINESS_RULE_DEFAULTS)) {
      await expect(assertBusinessRule(key, value), key).resolves.toBeUndefined();
      if (typeof value !== 'boolean') await accepted(key, value);
    }
  });

  it('every number rule is in the table', () => {
    const numbers = Object.keys(BUSINESS_RULE_DEFAULTS).filter((k) => typeof BUSINESS_RULE_DEFAULTS[k].value === 'number');
    expect(LIMITS.map(([k]) => k).sort()).toEqual(numbers.sort());
  });

  it.each(LIMITS)('%s takes %d to %d and nothing else', async (key, min, max) => {
    saved = { ...WIDE };
    await accepted(key, min);
    await accepted(key, max);
    const step = ANY_NUMBER(key) ? 0.0001 : 1;
    for (const value of [min - step, max + step, String(min), 'abc', null, true, [min], {}, NaN, Infinity]) await refused(key, value);
    if (!ANY_NUMBER(key)) await refused(key, min + 0.5, /whole number/);
  });

  it('on/off rules take only true or false', async () => {
    const keys = Object.keys(BUSINESS_RULE_DEFAULTS).filter((k) => typeof BUSINESS_RULE_DEFAULTS[k].value === 'boolean');
    for (const key of keys) for (const value of ['true', 1, 0, null, []]) await refused(key, value, /must be true or false/);
  });

  it('says what is wrong in plain words', async () => {
    await refused('AUTO_RELEASE_HOURS', 1000, 'Auto-release must be 24 to 168 hours');
    await refused('MIN_OFFER_PRICE_CENTS', 50, 'Lowest offer price must be $1 to $500');
    await refused('PLATFORM_FEE_RATE', 30, 'Makora fee on bookings must be 0 to 0.3 (0% to 30%)');
  });

  it('refuses an unknown rule', async () => {
    for (const key of ['K', 'STUDIO_TRIAL_DAYS', 'EARNINGS_GOAL_OTHER', 'constructor', '__proto__', 'auto_release_hours']) await refused(key, 1, /^Unknown/);
  });

  it('checks a rule against the saved rule it goes with, from both sides', async () => {
    saved = { AUTO_RELEASE_REMINDER_HOURS: 30, AUTO_RELEASE_HOURS: 40 };
    await refused('AUTO_RELEASE_HOURS', 30, /reminder must be fewer hours/);
    await accepted('AUTO_RELEASE_HOURS', 31);
    await refused('AUTO_RELEASE_REMINDER_HOURS', 40, /reminder must be fewer hours/);
    await accepted('AUTO_RELEASE_REMINDER_HOURS', 39);

    saved = { MEETUP_CAPACITY_MIN: 10, MEETUP_CAPACITY_MAX: 20 };
    await refused('MEETUP_CAPACITY_MIN', 21, /Smallest meetup/);
    await refused('MEETUP_CAPACITY_MAX', 9, /Smallest meetup/);
    await accepted('MEETUP_CAPACITY_MAX', 10);

    saved = { MIN_OFFER_PRICE_CENTS: 3000, MAX_OFFER_PRICE_CENTS: 9000 };
    await refused('MIN_OFFER_PRICE_CENTS', 9001, /Lowest price/);
    await refused('MAX_OFFER_PRICE_CENTS', 2999, /Lowest price/);
    await accepted('MIN_OFFER_PRICE_CENTS', 9000);

    saved = { CREATOR_MIN_PORTFOLIO: 4, FREE_PORTFOLIO_LIMIT: 8 };
    await refused('CREATOR_MIN_PORTFOLIO', 9, /Items needed/);
    await refused('FREE_PORTFOLIO_LIMIT', 3, /Items needed/);

    saved = { FREE_MAX_RADIUS_MI: 30, PLUS_MAX_RADIUS_MI: 100 };
    await refused('FREE_MAX_RADIUS_MI', 101, /Free search radius/);
    await refused('PLUS_MAX_RADIUS_MI', 29, /Free search radius/);
    await accepted('PLUS_MAX_RADIUS_MI', 0); // no limit
    saved.PLUS_MAX_RADIUS_MI = 0;
    await accepted('FREE_MAX_RADIUS_MI', 500);
  });

  it('uses the default of the other rule when it has no saved row', async () => {
    await refused('AUTO_RELEASE_HOURS', 24, /reminder must be fewer hours/);
    await refused('MEETUP_CAPACITY_MAX', 1, /2 to 500/);
    await refused('MAX_OFFER_PRICE_CENTS', 1499, /\$15 to/);
    await refused('FREE_PORTFOLIO_LIMIT', 2, /Items needed/);
  });
});

describe('list and text rules', () => {
  const W = { plan: 'WEEKLY', cents: 499 };
  const M = { plan: 'MONTHLY', cents: 999 };
  const Y = { plan: 'ANNUAL', cents: 5999 };

  it('Plus prices: each plan once, whole cents above 0', async () => {
    await accepted('PLUS_PRICES', [Y, M, W]);
    for (const value of ['abc', null, {}, [], [W, M], [W, M, M], [W, M, Y, Y], [W, M, null], [W, M, 'ANNUAL'], [W, M, { plan: 'DAILY', cents: 1 }], [W, M, { plan: 'ANNUAL' }], [W, M, { ...Y, note: 'x' }]]) {
      await refused('PLUS_PRICES', value, /once each/);
    }
    for (const cents of [0, -1, 9.5, '5999', 'abc', null]) await refused('PLUS_PRICES', [W, M, { plan: 'ANNUAL', cents }], /whole number of cents above 0/);
  });

  it('Plus perks: known names only, each once', async () => {
    await accepted('PLUS_PERKS', ['MEETUPS', 'FEATURED']);
    for (const value of ['MEETUPS', [], null, ['FREE_MONEY'], ['MEETUPS', 1], ['MEETUPS', 'MEETUPS']]) await refused('PLUS_PERKS', value, /Plus perks/);
  });

  it('strike steps: known steps that never get milder', async () => {
    await accepted('STRIKE_LADDER', ['WARNING', 'WARNING', 'TRUSTED_LOSS', 'REMOVAL']);
    for (const value of ['WARNING', [], null, ['BAN'], [null], ['REMOVAL', 'WARNING'], Array(11).fill('WARNING')]) await refused('STRIKE_LADDER', value, /strike step/i);
  });

  it('radius choices: whole miles, each once', async () => {
    await accepted('RADIUS_CHIPS_FREE_MI', [5, 500]);
    await accepted('RADIUS_CHIPS_PLUS_MI', [5000]);
    for (const value of [5, '5,10', [], null, [0], [5, 5], [2.5], ['5'], [501]]) await refused('RADIUS_CHIPS_FREE_MI', value, /Free radius choices/);
    await refused('RADIUS_CHIPS_PLUS_MI', [5001], /Plus radius choices/);
  });

  it('app versions', async () => {
    for (const key of ['MIN_APP_VERSION_IOS', 'MIN_APP_VERSION_ANDROID']) {
      await accepted(key, '2.10.3');
      for (const value of ['', '1', '1.0', 1.2, 'v1.0.0', '1.0.0-beta', '1.0.0\n', null]) await refused(key, value, /version like 1\.2\.0/);
    }
  });

  it('emergency number: digits only, as the admin page sends it', async () => {
    for (const value of ['911', 112, '000']) await accepted('DEFAULT_EMERGENCY_NUMBER', value);
    for (const value of ['', '9', 'abc', '9 1 1', 9.11, -911, 1e21, null, ['911']]) await refused('DEFAULT_EMERGENCY_NUMBER', value, /2 to 15 digits/);
  });
});

describe('Studio client phone', () => {
  const body = { name: 'Mia Cole', email: 'mia@cole.co' };
  const GOOD = ['5550101', '555-0101', '+1 (555) 000-1111', '+44 20.7946.0958', '555 000 1111 x12', '555-000-1111 ext. 4', '(555) 000-1111 extension 42', '555\u00a0000\u00a01111'];
  const BAD = ['555', 'abc', '555-010', '555-0101 call me', '123 x4567', '5550101;1', '<5550101>', '()-+. ()-+.', '555-0101 x'];

  it('takes a full number, or none', () => {
    for (const phone of GOOD) {
      expect(StudioValidation.clientCreate.parse({ ...body, phone }).phone, phone).toBe(phone);
      expect(StudioValidation.contact.parse({ ...body, phone }).phone, phone).toBe(phone);
    }
    expect(StudioValidation.clientUpdate.parse({ phone: '' }).phone).toBeNull();
    expect(StudioValidation.clientUpdate.parse({ phone: null }).phone).toBeNull();
    expect(StudioValidation.clientUpdate.parse({}).phone).toBeUndefined();
  });

  it('refuses anything else, and the import keeps the contact without it', () => {
    for (const phone of BAD) {
      for (const schema of [StudioValidation.clientCreate, StudioValidation.clientUpdate]) {
        const r = schema.safeParse({ ...body, phone });
        expect(r.success, phone).toBe(false);
        expect(r.error?.issues[0].message).toBe('Enter a full phone number');
      }
      expect(StudioValidation.contact.parse({ ...body, phone })).toMatchObject({ name: 'Mia Cole', phone: null });
    }
    expect(StudioValidation.contact.parse({ ...body, phone: 5550101 }).phone).toBeNull();
    expect(StudioValidation.contact.parse(body).phone).toBeNull();
  });
});
