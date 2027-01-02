import type { BookingKind, BookingStatus, Prisma } from '../../../generated/prisma/client';

export type TBookingStatus = BookingStatus;
export type TBookingKind = BookingKind;

/** Allowed status changes (BOOK-03, data-model.md). Anything not listed is denied. */
export const TRANSITIONS: Record<BookingStatus, readonly BookingStatus[]> = {
  REQUESTED: ['ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED_BY_CLIENT', 'TAKEN'],
  // Video calls have no "on the way" step, so check-in may start straight from ACCEPTED.
  ACCEPTED: ['ON_THE_WAY', 'STARTED', 'CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR'],
  ON_THE_WAY: ['STARTED', 'CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR'],
  // REFUNDED from here is only the no-delivery refund (delivery overdue, nothing delivered).
  STARTED: ['DELIVERED', 'DISPUTED', 'REFUNDED'],
  DELIVERED: ['RELEASED', 'DISPUTED', 'CHANGES_REQUESTED'],
  // The client asked for a change: the creator delivers again, or a problem is reported. No release from here.
  // REFUNDED from here too: the new version did not come by the due date.
  CHANGES_REQUESTED: ['DELIVERED', 'DISPUTED', 'REFUNDED'],
  DISPUTED: ['RELEASED', 'REFUNDED'],
  RELEASED: [],
  DECLINED: [],
  EXPIRED: [],
  CANCELLED_BY_CLIENT: [],
  CANCELLED_BY_CREATOR: [],
  REFUNDED: [],
  TAKEN: [],
};

/** R3: a client may have one of these at a time (open Now requests of one group count as one). */
export const ACTIVE_STATUSES: BookingStatus[] = ['REQUESTED', 'ACCEPTED', 'ON_THE_WAY', 'STARTED'];

/** Defaults used when a BusinessRule row is missing. Add these keys to the seed. */
export const BOOKING_RULE_DEFAULTS = {
  PLATFORM_FEE_RATE: 0.1,
  REQUEST_WINDOW_NOW_MIN: 20,
  REQUEST_WINDOW_UNDER_6H_MIN: 30,
  REQUEST_WINDOW_6_24H_MIN: 120,
  REQUEST_WINDOW_1_3D_MIN: 360,
  REQUEST_WINDOW_OVER_3D_MIN: 720,
  REQUEST_CLOSE_BEFORE_START_MIN: 30,
  REQUEST_MIN_LEAD_MIN: 60,
  REQUEST_ASK_MAX: 3,
  REQUEST_SUGGEST_AFTER_MIN: 8,
  NOW_IGNORED_LIMIT: 3,
  CANCEL_FREE_WINDOW_HOURS: 48,
  CANCEL_LATE_REFUND_RATE: 0.5,
  CANCEL_CREDIT_SERVICE_RATE: 0.1,
  AUTO_RELEASE_HOURS: 48,
  CHANGE_ROUNDS_MAX: 2,
  AUTO_RELEASE_REMINDER_HOURS: 24,
  DELIVERY_DUE_DAYS: 7,
  DELIVERY_REFUND_GRACE_DAYS: 7,
  DELIVERY_EXTENSION_MAX: 2,
  DELIVERY_EXTENSION_MAX_DAYS: 7,
  DELIVERY_MORE_TIME_MAX: 2,
  DELIVERY_DUE_REMINDER_HOURS: 24,
  PAYOUT_DELAY_HOURS: 24,
  CHECKIN_MAX_ATTEMPTS: 3,
  ON_THE_WAY_OPEN_BEFORE_MIN: 180,
  CHECKIN_OPEN_BEFORE_MIN: 60,
  NO_SHOW_GRACE_MINUTES: 30,
  CLIENT_NO_SHOW_MINUTES: 15,
  CALL_OPEN_BEFORE_MIN: 10,
  CALL_GRACE_AFTER_MIN: 15,
} as const;

export type TBookingRuleKey = keyof typeof BOOKING_RULE_DEFAULTS;

/** Arrival time a creator gives when accepting a Now request (minutes). */
export const ARRIVAL_MINUTES = { min: 5, max: 180 } as const;

/**
 * An accept that has not finished after this long crashed half way. Must stay above the longest
 * capture call (CAPTURE_REQUEST in payment.provider.ts).
 */
export const ACCEPT_CLAIM_STALE_MS = 2 * 60_000;

/** After this long an unfinished accept is given up: the card is let go instead of charged out of the blue. */
export const ACCEPT_CLAIM_GIVE_UP_MS = 15 * 60_000;

/**
 * Bookings a creator may see or have counted: accepted once, paid with credit only, or with a confirmed
 * card hold. (Before accept the only HOLD line is the one written when Stripe confirms the hold.)
 * An unfinished payment for a chat offer is never one of them (ADR-0020).
 */
export const SEEN_BY_CREATOR = {
  OR: [{ acceptedAt: { not: null } }, { chatOfferId: null, paymentIntentId: null }, { chatOfferId: null, ledger: { some: { kind: 'HOLD' } } }],
} satisfies Prisma.BookingWhereInput;

/** Ledger entry status values. */
export const LEDGER_STATUS = {
  done: 'DONE',
  scheduled: 'SCHEDULED',
  processing: 'PROCESSING',
  failed: 'FAILED',
} as const;

/** Statuses with no next step (nothing open, no money still moving on the booking). */
export const FINAL_STATUSES = (Object.keys(TRANSITIONS) as BookingStatus[]).filter((s) => TRANSITIONS[s].length === 0);
