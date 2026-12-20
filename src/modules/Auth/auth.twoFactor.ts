import crypto from 'crypto';
import httpStatus from 'http-status';
import jwt, { JwtPayload } from 'jsonwebtoken';
import { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import {
  decryptSecret,
  deriveKey,
  encryptSecret,
  findRecoveryHash,
  hashRecoveryCode,
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  otpauthUrl,
} from './auth.totp';

// Second login step for admin accounts (ADR-0021). The password step gives only a challenge token.
// Every admin session carries `mfa`: the moment two-step login was turned on. After a reset that moment
// is gone, so sessions and access tokens opened before it stop working.

const CHALLENGE_PURPOSE = 'admin-2fa';
const CHALLENGE_TTL = '10m';
export const TWO_FACTOR_MAX_ATTEMPTS = 5;
export const TWO_FACTOR_WINDOW_MS = 15 * 60_000;

type TStep = 'SETUP' | 'VERIFY';
type TLoginUser = { id: string; email: string; passwordHash: string | null };
type TAdmin = { id: string; totpSecretEnc: string | null; totpEnabledAt: Date | null };

/** Clears two-step login; the next login sets it up again. */
export const twoFactorCleared = {
  totpSecretEnc: null,
  totpEnabledAt: null,
  totpLastStep: null,
  recoveryCodeHashes: [] as string[],
  twoFactorAttempts: 0,
  twoFactorWindowAt: null,
};

/** True when this admin still has a login and the session was opened with the current two-step setup. */
export const adminSessionValid = async (email: string, mfa: unknown): Promise<boolean> => {
  if (typeof mfa !== 'number') return false;
  const admin = await prisma.adminUser.findUnique({
    where: { email },
    select: { removedAt: true, totpEnabledAt: true },
  });
  return !!admin && !admin.removedAt && admin.totpEnabledAt?.getTime() === mfa;
};

/** Setup is also needed when the stored secret no longer opens (the server secret was changed). */
const stepFor = (admin: TAdmin): TStep =>
  admin.totpEnabledAt && decryptSecret(admin.id, admin.totpSecretEnc) ? 'VERIFY' : 'SETUP';

// Ties a challenge to the password it was given for: a password change ends it.
const passwordMark = (user: TLoginUser) =>
  crypto.createHmac('sha256', deriveKey('challenge')).update(`${user.id}:${user.passwordHash}`).digest('base64url');

const challengeExpired = () =>
  codedError(httpStatus.UNAUTHORIZED, 'This login took too long. Please log in again.', 'CHALLENGE_EXPIRED');
const wrongCode = () => codedError(httpStatus.BAD_REQUEST, 'The code is wrong or was already used.', 'INVALID_CODE');

/** After a correct admin password. Null when this account has no admin login (any more). */
export const startTwoFactor = async (user: TLoginUser) => {
  const admin = await prisma.adminUser.findUnique({ where: { email: user.email } });
  if (!admin || admin.removedAt) return null;
  const twoFactor = stepFor(admin);
  const challengeToken = jwt.sign(
    { purpose: CHALLENGE_PURPOSE, step: twoFactor, adm: admin.id, sub: user.id, pw: passwordMark(user) },
    deriveKey('challenge'), // own key, so it never passes as an access or refresh token
    { algorithm: 'HS256', expiresIn: CHALLENGE_TTL },
  );
  return { twoFactor, challengeToken };
};

/** Reads the challenge and checks again that this login may go on. */
const openChallenge = async (token: string, step: TStep) => {
  let claims: JwtPayload;
  try {
    claims = jwt.verify(token, deriveKey('challenge'), { algorithms: ['HS256'] }) as JwtPayload;
  } catch {
    throw challengeExpired();
  }
  if (claims.purpose !== CHALLENGE_PURPOSE || claims.step !== step || !claims.adm || !claims.sub) throw challengeExpired();
  const [admin, user] = await Promise.all([
    prisma.adminUser.findUnique({ where: { id: claims.adm as string } }),
    prisma.user.findUnique({ where: { id: claims.sub } }),
  ]);
  if (
    !admin || admin.removedAt || !user || user.deletedAt || user.suspendedAt ||
    user.role !== 'ADMIN' || user.email !== admin.email ||
    passwordMark(user) !== claims.pw || stepFor(admin) !== step
  ) {
    throw challengeExpired();
  }
  return { admin, user };
};

/**
 * Counts this try before the code is looked at, so requests sent together cannot pass the limit.
 * A right code gives its own try back; wrong ones stay counted for the window.
 */
const takeAttempt = async (id: string) => {
  const now = new Date();
  const windowStart = new Date(now.getTime() - TWO_FACTOR_WINDOW_MS);
  const fresh = await prisma.adminUser.updateMany({
    where: { id, OR: [{ twoFactorWindowAt: null }, { twoFactorWindowAt: { lte: windowStart } }] },
    data: { twoFactorAttempts: 1, twoFactorWindowAt: now },
  });
  if (fresh.count === 1) return;
  const { count } = await prisma.adminUser.updateMany({
    where: { id, twoFactorWindowAt: { gt: windowStart }, twoFactorAttempts: { lt: TWO_FACTOR_MAX_ATTEMPTS } },
    data: { twoFactorAttempts: { increment: 1 } },
  });
  if (count !== 1) {
    throw codedError(httpStatus.TOO_MANY_REQUESTS, 'Too many wrong codes. Try again in 15 minutes.', 'TOO_MANY_ATTEMPTS');
  }
};
const giveBack = { twoFactorAttempts: { decrement: 1 } };

/** A new secret on every call, so a secret someone else asked for earlier is never the one turned on. */
export const setupTwoFactor = async (challengeToken: string) => {
  const { admin } = await openChallenge(challengeToken, 'SETUP');
  if (admin.totpEnabledAt) logger.warn({ adminId: admin.id }, 'admin two-step secret could not be opened; setting up again');
  const secret = newTotpSecret();
  const { count } = await prisma.adminUser.updateMany({
    where: { id: admin.id, removedAt: null, totpEnabledAt: admin.totpEnabledAt, totpSecretEnc: admin.totpSecretEnc },
    data: { totpSecretEnc: encryptSecret(admin.id, secret), totpEnabledAt: null, totpLastStep: null, recoveryCodeHashes: [] },
  });
  if (count !== 1) throw codedError(httpStatus.CONFLICT, 'Setup was started twice. Please try again.', 'SETUP_CHANGED');
  return { secret, otpauthUrl: otpauthUrl(admin.email, secret) };
};

export const enableTwoFactor = async (challengeToken: string, code: string) => {
  const { admin, user } = await openChallenge(challengeToken, 'SETUP');
  const secret = decryptSecret(admin.id, admin.totpSecretEnc);
  if (!secret || admin.totpEnabledAt) throw codedError(httpStatus.BAD_REQUEST, 'Start the setup first.', 'SETUP_NEEDED');
  await takeAttempt(admin.id);
  const step = matchTotp(secret, code, null);
  if (step === null) throw wrongCode();

  const enabledAt = new Date();
  const recoveryCodes = newRecoveryCodes();
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.adminUser.updateMany({
      where: { id: admin.id, removedAt: null, totpEnabledAt: null, totpSecretEnc: admin.totpSecretEnc },
      data: {
        totpEnabledAt: enabledAt,
        totpLastStep: step,
        recoveryCodeHashes: recoveryCodes.map((c) => hashRecoveryCode(admin.id, c)),
        ...giveBack,
      },
    });
    if (count !== 1) throw wrongCode();
    await tx.auditLog.create({ data: { adminId: admin.id, action: 'ADMIN_2FA_ENABLE', target: `admin:${admin.email}` } });
  });
  return { user, mfa: enabledAt.getTime(), recoveryCodes };
};

export const verifyTwoFactor = async (challengeToken: string, code: string) => {
  const { admin, user } = await openChallenge(challengeToken, 'VERIFY');
  const secret = decryptSecret(admin.id, admin.totpSecretEnc);
  if (!secret || !admin.totpEnabledAt) throw challengeExpired();
  await takeAttempt(admin.id);
  // The same setup must still be in place when the code is used up.
  const same = { id: admin.id, removedAt: null, totpEnabledAt: admin.totpEnabledAt, totpSecretEnc: admin.totpSecretEnc };

  if (/^\d{6}$/.test(code)) {
    const step = matchTotp(secret, code, admin.totpLastStep);
    if (step === null) throw wrongCode();
    // Conditional, so the same code sent twice at once works only once.
    const { count } = await prisma.adminUser.updateMany({
      where: { ...same, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
      data: { totpLastStep: step, ...giveBack },
    });
    if (count !== 1) throw wrongCode();
  } else {
    const hash = findRecoveryHash(admin.id, code, admin.recoveryCodeHashes);
    if (!hash) throw wrongCode();
    const left = admin.recoveryCodeHashes.filter((h) => h !== hash);
    await prisma.$transaction(async (tx) => {
      // The list must be unchanged: two codes used at once must not bring each other back.
      const { count } = await tx.adminUser.updateMany({
        where: { ...same, recoveryCodeHashes: { equals: admin.recoveryCodeHashes } },
        data: { recoveryCodeHashes: left, ...giveBack },
      });
      if (count !== 1) throw wrongCode();
      await tx.auditLog.create({
        data: { adminId: admin.id, action: 'ADMIN_RECOVERY_CODE_USED', target: `admin:${admin.email}`, meta: { left: left.length } },
      });
    });
  }
  return { user, mfa: admin.totpEnabledAt.getTime() };
};
