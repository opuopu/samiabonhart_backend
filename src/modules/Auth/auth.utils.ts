import { Buffer } from 'buffer';
import crypto from 'crypto';
import jwt, { JwtPayload, SignOptions } from 'jsonwebtoken';
import config from '../../config';
import {
  CODE_LENGTH,
  HANDLE_REGEX,
  MIN_AGE,
  PLACEHOLDER_HANDLE_PREFIX,
  RESERVED_HANDLES,
  RESERVED_SUBSTRINGS,
} from './auth.constant';

/** `mfa` is set on admin sessions only: when their two-step login was turned on (ADR-0021). */
export type TAccessPayload = { id: string; email: string; role: string; mfa?: number };
export type TRefreshPayload = { sub: string; jti: string; fam: string; mfa?: number };

export const createToken = (
  payload: object,
  secret: string,
  expiresIn: string,
) => jwt.sign(payload, secret, { expiresIn: expiresIn as SignOptions['expiresIn'] });

export const verifyToken = (token: string, secret: string) =>
  jwt.verify(token, secret) as JwtPayload;

export const createAccessToken = (p: TAccessPayload) =>
  createToken(p, config.jwt_access_secret as string, config.jwt_access_expires_in || '15m');

export const createRefreshJwt = (p: TRefreshPayload) =>
  createToken(p, config.jwt_refresh_secret as string, config.jwt_refresh_expires_in || '30d');

export const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

// ---- One-time codes ----
export const generateCode = () =>
  crypto.randomInt(0, 10 ** CODE_LENGTH).toString().padStart(CODE_LENGTH, '0');

/** Keyed hash so a leaked table cannot be brute-forced offline without the secret. */
export const hashCode = (email: string, code: string) =>
  crypto
    .createHmac('sha256', config.jwt_refresh_secret || 'dev-secret')
    .update(`${email.toLowerCase()}:${code}`)
    .digest('hex');

export const codeMatches = (email: string, code: string, codeHash: string) => {
  const a = Buffer.from(hashCode(email, code), 'hex');
  const b = Buffer.from(codeHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// ---- Handles (R1) ----
export const normalizeHandle = (raw: string) => raw.trim().replace(/^@/, '').toLowerCase();

export type THandleCheck = { ok: true } | { ok: false; reason: string };

export const checkHandleRules = (handle: string): THandleCheck => {
  if (handle.length < 3 || handle.length > 20) {
    return { ok: false, reason: 'Handle must be 3 to 20 characters.' };
  }
  if (!HANDLE_REGEX.test(handle)) {
    return {
      ok: false,
      reason: 'Use a-z, 0-9, dot or underscore. No dot at the start or end, no double dots.',
    };
  }
  if (
    handle.startsWith(PLACEHOLDER_HANDLE_PREFIX) ||
    RESERVED_HANDLES.includes(handle) ||
    RESERVED_SUBSTRINGS.some((w) => handle.includes(w))
  ) {
    return { ok: false, reason: 'This handle is reserved.' };
  }
  return { ok: true };
};

export const placeholderHandle = () =>
  PLACEHOLDER_HANDLE_PREFIX + crypto.randomBytes(6).toString('hex');

export const isPlaceholderHandle = (handle: string) =>
  handle.startsWith(PLACEHOLDER_HANDLE_PREFIX);

// ---- Age (R1, AUTH-05) ----
/** Full years between birthday and now, by calendar date (UTC). */
export const ageOn = (birthday: Date, now: Date = new Date()) => {
  let age = now.getUTCFullYear() - birthday.getUTCFullYear();
  const m = now.getUTCMonth() - birthday.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < birthday.getUTCDate())) age -= 1;
  return age;
};

export const isAdult = (birthday: Date, now: Date = new Date()) =>
  ageOn(birthday, now) >= MIN_AGE;

/** Parse "YYYY-MM-DD" strictly into a UTC date, or null. */
export const parseDateOnly = (value: string): Date | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (
    d.getUTCFullYear() !== Number(m[1]) ||
    d.getUTCMonth() !== Number(m[2]) - 1 ||
    d.getUTCDate() !== Number(m[3])
  ) {
    return null;
  }
  return d;
};
