export const UserSearchableFields = ['displayName', 'handle', 'email'];

/** AUTH-11: a social-login user (no password) may delete the account only this soon after signing in. */
export const RECENT_SIGNIN_MINUTES = 10;

/** AUTH-11: bookings in these states block account deletion (money or a session is still open). */
export const OPEN_BOOKING_STATUSES = ['REQUESTED', 'ACCEPTED', 'ON_THE_WAY', 'STARTED', 'DELIVERED', 'CHANGES_REQUESTED', 'DISPUTED'] as const;

export const DELETE_ACCOUNT_CODES = {
  openBooking: 'OPEN_BOOKING',
  pendingPayout: 'PENDING_PAYOUT',
  wrongPassword: 'WRONG_PASSWORD',
  reauthRequired: 'REAUTH_REQUIRED',
} as const;
