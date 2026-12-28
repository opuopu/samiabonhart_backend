export const UserSearchableFields = ['displayName', 'handle', 'email'];

/** AUTH-11: bookings in these states block account deletion (money or a session is still open). */
export const OPEN_BOOKING_STATUSES = ['REQUESTED', 'ACCEPTED', 'ON_THE_WAY', 'STARTED', 'DELIVERED', 'CHANGES_REQUESTED', 'DISPUTED'] as const;

export const DELETE_ACCOUNT_CODES = {
  openBooking: 'OPEN_BOOKING',
  pendingPayout: 'PENDING_PAYOUT',
  wrongPassword: 'WRONG_PASSWORD',
  /** The account has a password and none was sent. */
  passwordRequired: 'PASSWORD_REQUIRED',
  /** The account has no password (Apple or Google) and no emailed code was sent. */
  codeRequired: 'CODE_REQUIRED',
} as const;
