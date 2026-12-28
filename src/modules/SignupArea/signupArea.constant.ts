export const SIGNUP_AREA_RULE = 'SIGNUP_AREA_LIMIT';
export const SIGNUP_AREA_CLOSED = 'SIGNUP_AREA_CLOSED';
export const SIGNUP_AREA_CLOSED_MESSAGE = 'Makora is not open in your area yet. Set your city in the app or join the list.';

/** Waitlist requests per user in the window. */
export const WAITLIST_LIMIT = { windowMs: 15 * 60_000, limit: 10 };

/** Pause between waitlist emails, to stay under the email provider's limit of 2 a second. */
export const WAITLIST_PACE_MS = 600;

/** Places shown to an admin. */
export const WAITLIST_PLACES_MAX = 50;
