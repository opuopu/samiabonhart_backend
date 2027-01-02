// Default values and notes for every BusinessRule. Used by the seed.
// Unconfirmed numbers are listed in docs/05-delivery/blockers.md.
export const BUSINESS_RULE_DEFAULTS: Record<string, { value: unknown; note: string }> = {
  PLATFORM_FEE_RATE: { value: 0.1, note: 'Makora fee: 10% of price (creator gets 90%)' },
  REQUEST_WINDOW_NOW_MIN: { value: 20, note: 'Minutes a creator has to answer a Now request' },
  REQUEST_WINDOW_UNDER_6H_MIN: { value: 30, note: 'Minutes to answer when the session starts in under 6 hours' },
  REQUEST_WINDOW_6_24H_MIN: { value: 120, note: 'Minutes to answer when the session starts in 6 to 24 hours' },
  REQUEST_WINDOW_1_3D_MIN: { value: 360, note: 'Minutes to answer when the session starts in over 24 hours, up to 3 days' },
  REQUEST_WINDOW_OVER_3D_MIN: { value: 720, note: 'Minutes to answer when the session starts in over 3 days' },
  REQUEST_CLOSE_BEFORE_START_MIN: { value: 30, note: 'A scheduled request closes at least this many minutes before the start' },
  REQUEST_MIN_LEAD_MIN: { value: 60, note: 'Earliest start for a scheduled request (minutes from now)' },
  REQUEST_ASK_MAX: { value: 3, note: 'Creators a client can ask at once (Now requests only)' },
  REQUEST_SUGGEST_AFTER_MIN: { value: 8, note: 'Minutes before the app suggests asking another creator' },
  AVAILABLE_NOW_MAX_MIN: { value: 480, note: 'Minutes before "Available now" turns off by itself (480 at the least)' },
  NOW_IGNORED_LIMIT: { value: 3, note: 'Now requests ignored in a row before "Available now" turns off' },
  FREE_MAX_RADIUS_MI: { value: 30, note: 'Free search radius cap (miles)' },
  PLUS_MAX_RADIUS_MI: { value: 0, note: 'Plus search radius cap (miles); 0 = no limit' },
  RADIUS_CHIPS_FREE_MI: { value: [5, 10, 30], note: 'Free radius chips' },
  RADIUS_CHIPS_PLUS_MI: { value: [60, 100], note: 'Extra radius chips for Plus' },
  DEFAULT_RADIUS_MI: { value: 10, note: 'Default radius chip' },
  TEASER_MAX_COUNT: { value: 12, note: 'Max locked-profile teasers shown to free users' },
  PLUS_PERKS: {
    value: ['RADIUS_ANYWHERE', 'OTHER_CITIES', 'MESSAGE_BEFORE_BOOKING', 'VIEWER_NAMES', 'PRIVATE_BROWSING', 'ALL_PROFILE_STYLES', 'MEETUPS', 'FEATURED'],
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
// 48 again since the client notes of 2027-01 (was 72 from 2026-12-24); the clock restarts on every new delivery.
BUSINESS_RULE_DEFAULTS.AUTO_RELEASE_HOURS = { value: 48, note: 'Hours after the latest delivery before payment releases to the creator on its own (also the report window)' };
BUSINESS_RULE_DEFAULTS.CHANGE_ROUNDS_MAX = { value: 2, note: 'Times a client can ask for a change on one booking' };
// Delivery due date and no-delivery refund (owner decision 2026-12-26); defaults match BOOKING_RULE_DEFAULTS.
BUSINESS_RULE_DEFAULTS.DELIVERY_DUE_DAYS = { value: 7, note: 'Days after the session ends before the first delivery is due' };
BUSINESS_RULE_DEFAULTS.DELIVERY_REFUND_GRACE_DAYS = { value: 7, note: 'Days after the delivery due date before an undelivered booking is refunded in full on its own' };
BUSINESS_RULE_DEFAULTS.DELIVERY_EXTENSION_MAX = { value: 2, note: 'Times a creator can ask for more time to deliver on one booking' };
BUSINESS_RULE_DEFAULTS.DELIVERY_EXTENSION_MAX_DAYS = { value: 7, note: 'Most days one extension can add to the delivery due date' };
BUSINESS_RULE_DEFAULTS.DELIVERY_MORE_TIME_MAX = { value: 2, note: 'Times a client can give more time after the delivery due date passed' };
BUSINESS_RULE_DEFAULTS.DELIVERY_DUE_REMINDER_HOURS = { value: 24, note: 'Hours before the delivery due date when the creator gets a reminder' };
BUSINESS_RULE_DEFAULTS.PAYOUT_DELAY_HOURS = { value: 24, note: 'Hours after release before the creator transfer is sent' };
BUSINESS_RULE_DEFAULTS.CHECKIN_MAX_ATTEMPTS = { value: 3, note: 'Wrong check-in code tries before check-in locks' };
BUSINESS_RULE_DEFAULTS.NO_SHOW_GRACE_MINUTES = { value: 30, note: 'Minutes after start before a client can report a creator no-show' };
BUSINESS_RULE_DEFAULTS.CLIENT_NO_SHOW_MINUTES = { value: 15, note: 'Minutes after start before a creator can mark a client no-show (Refund Policy: no refund, creator paid in full less the fee)' };

// Added with schema v1.2 (ADR-0010).
BUSINESS_RULE_DEFAULTS.MIN_APP_VERSION_IOS = { value: '1.0.0', note: 'Oldest iOS app version allowed; older builds must update' };
BUSINESS_RULE_DEFAULTS.MIN_APP_VERSION_ANDROID = { value: '1.0.0', note: 'Oldest Android app version allowed; older builds must update' };
BUSINESS_RULE_DEFAULTS.VIOLATIONS_PER_WARNING = { value: 3, note: 'Contact-blocker violations that add one automatic strike' };
BUSINESS_RULE_DEFAULTS.MEETUP_FEE_PERCENT = { value: 10, note: 'Makora fee (percent) on paid meetup seats' };
BUSINESS_RULE_DEFAULTS.DEFAULT_EMERGENCY_NUMBER = { value: '911', note: 'Emergency number used when the city has none set' };
BUSINESS_RULE_DEFAULTS.AUTO_RELEASE_REMINDER_HOURS = { value: 24, note: 'Hours before auto-release when the client gets a reminder' };
BUSINESS_RULE_DEFAULTS.IDEMPOTENCY_TTL_HOURS = { value: 24, note: 'Hours a saved idempotency response is kept' };

// Added by the payments work (PAY-07). [VERIFY] with the client: tips 100% to the creator?
BUSINESS_RULE_DEFAULTS.TIP_FEE_RATE = { value: 0, note: 'Makora fee on tips (0 = creator keeps 100% of the tip)' };

// Added by paid meetups and workshops (COMM-07, COMM-02). Defaults also in SeatPayment/seatPayment.rules.ts.
BUSINESS_RULE_DEFAULTS.WORKSHOP_FEE_PERCENT = { value: 10, note: 'Makora fee (percent) on paid workshop seats' };
BUSINESS_RULE_DEFAULTS.SEAT_FULL_REFUND_HOURS = { value: 24, note: 'Paid meetup/workshop seat: full refund if the member cancels at least this many hours before the start' };
BUSINESS_RULE_DEFAULTS.SEAT_LATE_REFUND_RATE = { value: 0, note: 'Paid seat: share refunded when the member cancels later than that (0 = none)' };
BUSINESS_RULE_DEFAULTS.SEAT_HOLD_MINUTES = { value: 30, note: 'Minutes an unpaid seat is kept before it is released' };
BUSINESS_RULE_DEFAULTS.WORKSHOP_SEATS_MAX = { value: 100, note: 'Most seats a workshop can have' };

// Added by the creator access work (ADR-0012).
BUSINESS_RULE_DEFAULTS.CREATOR_CODE_REQUIRED = { value: true, note: 'Creators need an admin access code or an approved request before creator setup' };

// Added by invites and agency perks (ADR-0013).
BUSINESS_RULE_DEFAULTS.AGENCY_PLUS_DAYS = { value: 365, note: 'Days of free Makora Plus given when an agency code is redeemed' };
BUSINESS_RULE_DEFAULTS.CREATOR_REAPPLY_DAYS = { value: 30, note: 'Days a declined creator waits before submitting the profile again' };
BUSINESS_RULE_DEFAULTS.COMP_PLUS_REMINDER_DAYS = { value: 30, note: 'Days before free Plus ends when the user gets a reminder' };

// Added by credit expiry (ADR-0013).
BUSINESS_RULE_DEFAULTS.CREDIT_EXPIRY_DAYS = { value: 365, note: 'Days after issue before unspent Makora credit expires' };
BUSINESS_RULE_DEFAULTS.CREDIT_EXPIRY_REMINDER_DAYS = { value: 30, note: 'Days before credit expires when the user gets a reminder' };

// Added by creator readiness (ADR-0014).
BUSINESS_RULE_DEFAULTS.CREATOR_MIN_PORTFOLIO = { value: 3, note: 'Portfolio items a creator needs before submitting for review and approval' };

// Added by sign-up areas (ADR-0024).
BUSINESS_RULE_DEFAULTS.SIGNUP_AREA_LIMIT = { value: true, note: 'New people can use Makora only near a city that is open for sign-up. Off = open everywhere' };
BUSINESS_RULE_DEFAULTS.CREATOR_AUTO_APPROVE = { value: false, note: 'Creators without a code are approved on their first complete submit, without a review. ID and payouts are still needed to be live' };


// Added by reminders and metrics (ADR-0016).
BUSINESS_RULE_DEFAULTS.PLUS_TRIAL_REMINDER_HOURS = { value: 24, note: 'Hours before a Plus trial ends when the user gets a reminder' };
BUSINESS_RULE_DEFAULTS.MEETUP_REMINDER_HOURS = { value: 2, note: 'Hours before a meetup starts when the host and attendees get a reminder' };

// Added by the AI assistant and support tickets (ADR-0017).
BUSINESS_RULE_DEFAULTS.AI_ENABLED = { value: true, note: 'Kill switch for every AI feature (assistant, drafts, summaries, report urgency)' };
BUSINESS_RULE_DEFAULTS.AI_MONTHLY_BUDGET_CENTS = { value: 5000, note: 'AI provider spend cap per calendar month (cents); over it, AI features return 503' };
BUSINESS_RULE_DEFAULTS.AI_ASSISTANT_DAILY_MESSAGES = { value: 20, note: 'In-app assistant messages a user can send per day' };
BUSINESS_RULE_DEFAULTS.PLUS_PRICES = {
  value: [{ plan: 'WEEKLY', cents: 499 }, { plan: 'MONTHLY', cents: 999 }, { plan: 'ANNUAL', cents: 5999 }],
  note: 'Makora Plus store prices (cents), shown to the assistant; the stores bill the real price',
};

// Added by AI phase 3 (ADR-0018).
BUSINESS_RULE_DEFAULTS.AI_BIO_DAILY = { value: 5, note: 'AI bio suggestions a creator can ask for per day' };
BUSINESS_RULE_DEFAULTS.AI_SEARCH_DAILY = { value: 30, note: 'AI smart searches a user can run per day; after that search falls back to plain text' };
BUSINESS_RULE_DEFAULTS.AI_TRANSLATE_DAILY = { value: 50, note: 'AI message translations a user can ask for per day (cached ones are free)' };
BUSINESS_RULE_DEFAULTS.AI_SCREEN_PHOTOS = { value: true, note: 'AI checks new avatar, portfolio and chat photos and flags them for admin review (never hides)' };
BUSINESS_RULE_DEFAULTS.AI_SCREEN_MESSAGES = { value: true, note: 'AI checks new chat messages and flags them for admin review (never hides)' };

// Added by chat attachments.
BUSINESS_RULE_DEFAULTS.CHAT_ATTACHMENTS_ENABLED = { value: true, note: 'Photos and PDF files can be sent in a chat once a booking is accepted' };

// Added by creator offers and remote sessions (ADR-0020). MIN_OFFER_PRICE_CENTS is above.
BUSINESS_RULE_DEFAULTS.MAX_OFFER_PRICE_CENTS = { value: 50000, note: 'Highest price (cents) of a custom or chat offer' };
BUSINESS_RULE_DEFAULTS.CUSTOM_OFFERS_MAX_ACTIVE = { value: 5, note: 'Custom offers a creator can have switched on at once' };
BUSINESS_RULE_DEFAULTS.REMOTE_SESSIONS_ENABLED = { value: false, note: 'Video and phone chats can be booked. Keep off until in-app calls are live' };

// Added by in-app calls (ADR-0023).
BUSINESS_RULE_DEFAULTS.CALL_OPEN_BEFORE_MIN = { value: 10, note: 'Minutes before the start when a video or audio call opens' };
BUSINESS_RULE_DEFAULTS.CALL_GRACE_AFTER_MIN = { value: 15, note: 'Minutes after the planned end when a video or audio call closes' };

// Scheduled bookings only; a Now booking has no such limit.
BUSINESS_RULE_DEFAULTS.ON_THE_WAY_OPEN_BEFORE_MIN = { value: 180, note: 'Minutes before the start when the creator can tap "I am on my way"' };
BUSINESS_RULE_DEFAULTS.CHECKIN_OPEN_BEFORE_MIN = { value: 60, note: 'Minutes before the start when the creator can check in with the code' };

// Added by the earnings goal calculator (T-059).
BUSINESS_RULE_DEFAULTS.EARNINGS_GOAL_BOOKINGS_DEFAULT = { value: 5, note: 'Earnings goal calculator: bookings per week the slider starts on' };
BUSINESS_RULE_DEFAULTS.EARNINGS_GOAL_RATE_DEFAULT_CENTS = { value: 7500, note: 'Earnings goal calculator: starting rate (cents) when the creator has no active offer' };
BUSINESS_RULE_DEFAULTS.EARNINGS_GOAL_RATE_MAX_CENTS = { value: 50000, note: 'Earnings goal calculator: highest rate (cents) on the slider' };
BUSINESS_RULE_DEFAULTS.EARNINGS_GOAL_BOOKINGS_MAX = { value: 30, note: 'Earnings goal calculator: most bookings per week on the slider' };
BUSINESS_RULE_DEFAULTS.EARNINGS_GOAL_NOTE = { value: 'Illustrative only, not guaranteed. Based on keeping 90% of each booking, before taxes.', note: 'Earnings goal calculator: disclaimer shown under the result' };

// Added by creator referral codes (ADR-0021). Whole cents, 0 or more.
BUSINESS_RULE_DEFAULTS.REFERRAL_DISCOUNT_CENTS = { value: 1000, note: 'Creator referral code: discount (cents) on the first booking with that creator, paid by Makora. 0 = off' };
BUSINESS_RULE_DEFAULTS.REFERRAL_MIN_BOOKING_CENTS = { value: 4000, note: 'Creator referral code: lowest booking price (cents) that gets the discount' };

// Added by Makora Studio (ADR-0026). Fee, storage and contract days still need the client's yes.
BUSINESS_RULE_DEFAULTS.STUDIO_ENABLED = { value: false, note: 'Makora Studio is shown in the app and can be used. Off = hidden for everyone' };
BUSINESS_RULE_DEFAULTS.STUDIO_INVOICE_FEE_RATE = { value: 0, note: 'Makora fee on Studio invoices and booking deposits (0 = none)' };
BUSINESS_RULE_DEFAULTS.STUDIO_CARD_FEE_RATE = { value: 0.029, note: 'Card processing fee taken from a Studio payment: share of the amount' };
BUSINESS_RULE_DEFAULTS.STUDIO_CARD_FEE_FIXED_CENTS = { value: 30, note: 'Card processing fee taken from a Studio payment: fixed part (cents)' };
BUSINESS_RULE_DEFAULTS.STUDIO_STORAGE_GB = { value: 10, note: 'File storage for each Studio creator (GB)' };
BUSINESS_RULE_DEFAULTS.STUDIO_CONTRACT_EXPIRY_DAYS = { value: 30, note: 'Days a client has to sign a contract' };
BUSINESS_RULE_DEFAULTS.STUDIO_REQUEST_EXPIRY_HOURS = { value: 48, note: 'Hours a creator has to answer a request from the booking link' };
BUSINESS_RULE_DEFAULTS.STUDIO_FILE_KEEP_DAYS = { value: 30, note: 'Days until a deleted Studio file is gone from storage. The legal text promises 30 at most' };
BUSINESS_RULE_DEFAULTS.STUDIO_GRACE_DAYS = { value: 7, note: 'Days Studio stays fully usable after the paid period ends, then it is read-only. Not for refunded plans' };
BUSINESS_RULE_DEFAULTS.STUDIO_RECORD_KEEP_YEARS = { value: 7, note: 'Years sent invoices, payments and signed contracts are kept after the account is deleted' };
