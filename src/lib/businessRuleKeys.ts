// Default values and notes for every BusinessRule. Used by the seed.
// Unconfirmed numbers are listed in docs/05-delivery/blockers.md.
export const BUSINESS_RULE_DEFAULTS: Record<string, { value: unknown; note: string }> = {
  PLATFORM_FEE_RATE: { value: 0.1, note: 'Makora fee: 10% of price (creator gets 90%)' },
  REQUEST_TTL_HOURS: { value: 24, note: 'Hours a creator has to answer a request before it expires' },
  FREE_MAX_RADIUS_MI: { value: 30, note: 'Free search radius cap (miles)' },
  PLUS_MAX_RADIUS_MI: { value: 100, note: 'Plus search radius cap (miles)' },
  RADIUS_CHIPS_FREE_MI: { value: [5, 10, 30], note: 'Free radius chips' },
  RADIUS_CHIPS_PLUS_MI: { value: [60, 100], note: 'Extra radius chips for Plus' },
  DEFAULT_RADIUS_MI: { value: 10, note: 'Default radius chip' },
  TEASER_MAX_COUNT: { value: 12, note: 'Max locked-profile teasers shown to free users' },
  PLUS_PERKS: {
    value: ['RADIUS_100', 'OTHER_CITIES', 'MESSAGE_BEFORE_BOOKING', 'VIEWER_NAMES', 'PRIVATE_BROWSING', 'ALL_PROFILE_STYLES', 'MEETUPS', 'FEATURED'],
    note: 'Perks unlocked by Makora Plus',
  },
  PLUS_TRIAL_DAYS: { value: 3, note: 'Free trial length for Makora Plus' },
  CANCEL_FREE_WINDOW_HOURS: { value: 48, note: 'Free cancellation until this many hours before start' },
  CANCEL_LATE_REFUND_RATE: { value: 0.5, note: 'Refund share when cancelling inside the window' },
  FREE_PORTFOLIO_LIMIT: { value: 6, note: 'Portfolio items a free creator can add' },
  TRUSTED_MIN_BOOKINGS: { value: 20, note: 'Trusted badge: completed bookings' },
  TRUSTED_MIN_CLIENTS: { value: 10, note: 'Trusted badge: unique clients' },
  TRUSTED_MIN_RATING: { value: 4.5, note: 'Trusted badge: average rating' },
  TRUSTED_REQUIRES_VERIFIED: { value: true, note: 'Trusted badge: ID verified' },
  MIN_OFFER_PRICE_CENTS: { value: 1500, note: 'Lowest price a creator can set' },
  MEETUP_CHAT_OPEN_DAYS: { value: 7, note: 'Days the meetup circle chat stays open' },
  MEETUP_CAPACITY_MIN: { value: 2, note: 'Meetup capacity minimum' },
  MEETUP_CAPACITY_MAX: { value: 100, note: 'Meetup capacity maximum' },
};

// Added by the safety/admin work (T-026..T-028).
BUSINESS_RULE_DEFAULTS.TRUSTED_MAX_CANCEL_RATE = { value: 0.05, note: 'Trusted badge: max share of cancelled bookings' };
BUSINESS_RULE_DEFAULTS.STRIKE_LADDER = { value: ['WARNING', 'TRUSTED_LOSS', 'REMOVAL'], note: 'Strike steps in order: warn, lose Trusted + meetup access, remove account' };

// Added by the community work (T-025).
BUSINESS_RULE_DEFAULTS.INVITE_CREDIT_CENTS = { value: 500, note: 'Makora credit (cents) given to the inviter and the new user when an invite code is redeemed' };
BUSINESS_RULE_DEFAULTS.INVITE_NEW_USER_DAYS = { value: 7, note: 'An invite code can be redeemed only by an account younger than this many days' };

// Added by the booking work (T-020..T-022); defaults match BOOKING_RULE_DEFAULTS.
BUSINESS_RULE_DEFAULTS.CANCEL_CREDIT_SERVICE_RATE = { value: 0.1, note: 'Share kept as a service fee when a cancellation is refunded as Makora credit' };
BUSINESS_RULE_DEFAULTS.AUTO_RELEASE_HOURS = { value: 48, note: 'Hours after delivery before payment releases to the creator on its own (also the report window)' };
BUSINESS_RULE_DEFAULTS.PAYOUT_DELAY_HOURS = { value: 24, note: 'Hours after release before the creator transfer is sent' };
BUSINESS_RULE_DEFAULTS.CHECKIN_MAX_ATTEMPTS = { value: 3, note: 'Wrong check-in code tries before check-in locks' };
BUSINESS_RULE_DEFAULTS.NO_SHOW_GRACE_MINUTES = { value: 30, note: 'Minutes after start before a client can report a creator no-show' };
