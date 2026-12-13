import type { BookingStatus } from '../../../generated/prisma/client';

export type TBookingStatus = BookingStatus;

/** Allowed status changes (BOOK-03, data-model.md). Anything not listed is denied. */
export const TRANSITIONS: Record<BookingStatus, readonly BookingStatus[]> = {
  REQUESTED: ['ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED_BY_CLIENT'],
  // Video calls have no "on the way" step, so check-in may start straight from ACCEPTED.
  ACCEPTED: ['ON_THE_WAY', 'STARTED', 'CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR'],
  ON_THE_WAY: ['STARTED', 'CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR'],
  STARTED: ['DELIVERED', 'DISPUTED'],
  DELIVERED: ['RELEASED', 'DISPUTED'],
  DISPUTED: ['RELEASED', 'REFUNDED'],
  RELEASED: [],
  DECLINED: [],
  EXPIRED: [],
  CANCELLED_BY_CLIENT: [],
  CANCELLED_BY_CREATOR: [],
  REFUNDED: [],
};

/** R3: a client may have one of these at a time. */
export const ACTIVE_STATUSES: BookingStatus[] = ['REQUESTED', 'ACCEPTED', 'ON_THE_WAY', 'STARTED'];

/** Defaults used when a BusinessRule row is missing. Add these keys to the seed. */
export const BOOKING_RULE_DEFAULTS = {
  PLATFORM_FEE_RATE: 0.1,
  REQUEST_TTL_HOURS: 24,
  CANCEL_FREE_WINDOW_HOURS: 48,
  CANCEL_LATE_REFUND_RATE: 0.5,
  CANCEL_CREDIT_SERVICE_RATE: 0.1,
  AUTO_RELEASE_HOURS: 48,
  AUTO_RELEASE_REMINDER_HOURS: 24,
  PAYOUT_DELAY_HOURS: 24,
  CHECKIN_MAX_ATTEMPTS: 3,
  NO_SHOW_GRACE_MINUTES: 30,
} as const;

export type TBookingRuleKey = keyof typeof BOOKING_RULE_DEFAULTS;

/** Ledger entry status values. */
export const LEDGER_STATUS = {
  done: 'DONE',
  scheduled: 'SCHEDULED',
  processing: 'PROCESSING',
  failed: 'FAILED',
} as const;

/** Statuses with no next step (nothing open, no money still moving on the booking). */
export const FINAL_STATUSES = (Object.keys(TRANSITIONS) as BookingStatus[]).filter((s) => TRANSITIONS[s].length === 0);
