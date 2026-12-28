// Auth constants. These are technical limits, not business numbers.
export const CODE_LENGTH = 6;
export const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const CODE_MAX_ATTEMPTS = 5;
export const CODE_RESEND_COOLDOWN_MS = 60 * 1000;

export const CODE_PURPOSE = {
  verifyEmail: 'VERIFY_EMAIL',
  resetPassword: 'RESET_PASSWORD',
  deleteAccount: 'DELETE_ACCOUNT',
} as const;
export type TCodePurpose = (typeof CODE_PURPOSE)[keyof typeof CODE_PURPOSE];

export const MIN_AGE = 18;
export const PASSWORD_MIN_LENGTH = 8;

export const REFRESH_COOKIE = 'refreshToken';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';
/** Mobile apps send this header to also get the refresh token in the body. */
export const CLIENT_HEADER = 'x-client';

// R1: 3-20 chars, a-z 0-9 . _, no dot at start/end, no double dots.
export const HANDLE_REGEX = /^(?!\.)(?!.*\.\.)(?!.*\.$)[a-z0-9._]{3,20}$/;
/** Placeholder handles given before the user picks one. Users cannot pick this prefix. */
export const PLACEHOLDER_HANDLE_PREFIX = 'new_';

export const RESERVED_HANDLES = [
  'makora', 'admin', 'administrator', 'support', 'help', 'official', 'creator', 'creators',
  'client', 'clients', 'staff', 'team', 'mod', 'moderator', 'root', 'system', 'security',
  'api', 'app', 'www', 'mail', 'email', 'info', 'contact', 'billing', 'payments', 'payout',
  'legal', 'terms', 'privacy', 'about', 'settings', 'login', 'logout', 'signup', 'register',
  'me', 'null', 'undefined', 'plus', 'makoraplus', 'verified', 'news', 'blog', 'press',
];
/** Handles that contain these anywhere are blocked too (e.g. "makora_team"). */
export const RESERVED_SUBSTRINGS = ['makora', 'admin', 'official', 'support'];

export const SELF_ROLES = ['CLIENT', 'CREATOR', 'BOTH'] as const;

// ---- Password reset link (AUTH-2) ----
export const RESET_TOKEN_BYTES = 32;
export const RESET_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes

// ---- Text codes (Twilio Verify, AUTH-2) ----
export const SMS_PURPOSE = { login: 'LOGIN', verifyPhone: 'VERIFY_PHONE' } as const;
export type TSmsPurpose = (typeof SMS_PURPOSE)[keyof typeof SMS_PURPOSE];
export const SMS_CODE_TTL_MS = 10 * 60 * 1000; // same as Twilio Verify's default
export const SMS_MAX_ATTEMPTS = 5;
export const SMS_RESEND_COOLDOWN_MS = 60 * 1000;
export const SMS_WINDOW_MS = 60 * 60 * 1000;
/** Texts one number can ask for inside the window. */
export const SMS_MAX_PER_PHONE = 5;
/** Texts one address can ask for inside the window, over all numbers. */
export const SMS_MAX_PER_IP = 10;
/** E.164: a plus sign and 8 to 15 digits. */
export const PHONE_REGEX = /^\+[1-9]\d{7,14}$/;
