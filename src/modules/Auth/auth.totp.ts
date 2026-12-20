import { Buffer } from 'buffer';
import crypto from 'crypto';
import config from '../../config';

// Authenticator codes (TOTP, RFC 6238: SHA1, 6 digits, 30 seconds) and how their secrets are stored. ADR-0021.

const STEP_SECONDS = 30;
const DIGITS = 6;
const RECOVERY_CODES = 10;
const RECOVERY_CODE_LENGTH = 10; // 50 random bits
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** One key per use, all derived from the refresh secret, so no extra server setting is needed. */
export const deriveKey = (use: 'totp-secret' | 'recovery-code' | 'challenge'): Buffer => {
  if (!config.jwt_refresh_secret) throw new Error('JWT_REFRESH_SECRET is not set');
  return Buffer.from(crypto.hkdfSync('sha256', config.jwt_refresh_secret, '', `makora:admin:${use}:v1`, 32));
};

export const base32Encode = (buf: Buffer): string => {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return bits ? out + BASE32[(value << (5 - bits)) & 31] : out;
};

export const base32Decode = (text: string): Buffer => {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of text) {
    const index = BASE32.indexOf(ch);
    if (index < 0) throw new Error('Not base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
};

export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));

export const totpStep = (now: number = Date.now()) => Math.floor(now / 1000 / STEP_SECONDS);

/** The code for one time step. */
export const totpAt = (secret: string, step: number, digits: number = DIGITS): string => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
};

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** The time step (now, one before or one after) this code belongs to. Steps up to `lastStep` were used already. */
export const matchTotp = (secret: string, code: string, lastStep: number | null, now: number = Date.now()): number | null => {
  const current = totpStep(now);
  let found: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    const same = safeEqual(totpAt(secret, step), code);
    if (same && found === null && (lastStep === null || step > lastStep)) found = step;
  }
  return found;
};

export const otpauthUrl = (email: string, secret: string) =>
  `otpauth://totp/${encodeURIComponent(`Makora:${email}`)}?secret=${secret}&issuer=Makora&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;

/** AES-256-GCM, tied to the admin id so a value copied to another row does not open. */
export const encryptSecret = (adminId: string, secret: string): string => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey('totp-secret'), iv);
  cipher.setAAD(Buffer.from(adminId));
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
};

/** Null when it cannot be opened, e.g. after JWT_REFRESH_SECRET was changed. */
export const decryptSecret = (adminId: string, stored: string | null): string | null => {
  if (!stored) return null;
  const key = deriveKey('totp-secret');
  try {
    const [iv, tag, data] = stored.split('.').map((p) => Buffer.from(p, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(adminId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
};

/** Shown once, like ABCDE-FGH23. */
export const newRecoveryCodes = (): string[] =>
  Array.from({ length: RECOVERY_CODES }, () => {
    const code = Array.from(crypto.randomBytes(RECOVERY_CODE_LENGTH), (b) => BASE32[b & 31]).join('');
    return `${code.slice(0, 5)}-${code.slice(5)}`;
  });

export const hashRecoveryCode = (adminId: string, code: string): string =>
  crypto
    .createHmac('sha256', deriveKey('recovery-code'))
    .update(`${adminId}:${code.replace(/[\s-]/g, '').toUpperCase()}`)
    .digest('hex');

/** The stored hash this code matches, or null. Looks at every hash, so the time taken says nothing. */
export const findRecoveryHash = (adminId: string, code: string, hashes: string[]): string | null => {
  const wanted = hashRecoveryCode(adminId, code);
  return hashes.reduce<string | null>((hit, h) => (safeEqual(h, wanted) ? h : hit), null);
};
