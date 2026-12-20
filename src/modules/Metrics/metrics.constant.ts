/** Metric settings (ADR-0016). These shape reports only; no business number lives here. */
export const METRICS_DEFAULT_DAYS = 30;
export const METRICS_MAX_DAYS = 366;
export const METRICS_TOP_CITIES = 20;
/** "Booked after a meetup": the RSVP was made at most this many days before the booking. */
export const MEETUP_BOOKING_WINDOW_DAYS = 14;

/** Booking cancel tiers (R5) mapped to the report buckets. */
export const CANCEL_TIER_BUCKET: Record<string, 'free' | 'credit' | 'late' | 'noShow' | 'creator'> = {
  BEFORE_ACCEPT: 'free',
  EARLY: 'credit',
  LATE: 'late',
  NO_SHOW: 'noShow',
  CREATOR_CANCEL: 'creator',
};

export const SIGNUP_ROLES = ['CLIENT', 'CREATOR', 'BOTH'] as const;
export const SIGNUP_SOURCES = ['NONE', 'CREATOR_CODE', 'AGENCY_CODE', 'PERSONAL_INVITE', 'FRIEND_INVITE'] as const;
