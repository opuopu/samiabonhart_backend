export const CREATOR_CODE_RULE = 'CREATOR_CODE_REQUIRED';

/** Machine-readable codes the apps switch on (ADR-0012). */
export const ACCESS_ERROR = {
  required: 'CREATOR_ACCESS_REQUIRED',
  invalid: 'INVALID_CODE',
  expired: 'CODE_EXPIRED',
  usedUp: 'CODE_USED_UP',
  alreadyGranted: 'ALREADY_GRANTED',
  requestPending: 'REQUEST_PENDING',
  notPending: 'REQUEST_NOT_PENDING',
  codeTaken: 'CODE_TAKEN',
  notSendable: 'CODE_NOT_SENDABLE',
  emailFailed: 'EMAIL_FAILED',
} as const;

/** Redeem attempts per user in the window (guessing codes). */
export const REDEEM_LIMIT = { windowMs: 15 * 60_000, limit: 10 };

export const CODE_PATTERN = /^[A-Z0-9-]{4,32}$/;
export const normalizeCode = (raw: string) => raw.trim().toUpperCase();

/** Public code checks per IP in the window (no login yet, ADR-0013). */
export const CHECK_LIMIT = { windowMs: 15 * 60_000, limit: 20 };

export const REAPPLY_TOO_SOON = 'REAPPLY_TOO_SOON';

/** Free Plus from Makora (agency code or admin grant). */
export const COMP_PRODUCT = 'comp';

/** Personal codes: MKR- + 6 characters without look-alikes (no 0, O, 1, I). */
export const PERSONAL_PREFIX = 'MKR-';
export const PERSONAL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PERSONAL_LENGTH = 6;
/** Most personal codes one bulk call can make (ADR-0021). */
export const BULK_CODES_MAX = 100;
