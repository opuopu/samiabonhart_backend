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
} as const;

/** Redeem attempts per user in the window (guessing codes). */
export const REDEEM_LIMIT = { windowMs: 15 * 60_000, limit: 10 };

export const CODE_PATTERN = /^[A-Z0-9-]{4,32}$/;
export const normalizeCode = (raw: string) => raw.trim().toUpperCase();
