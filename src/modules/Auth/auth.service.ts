import bcryptJs from 'bcryptjs';
import crypto from 'crypto';
import httpStatus from 'http-status';
import jwt from 'jsonwebtoken';
import config from '../../config';
import AppError, { codedError } from '../../errors/AppError';
import { sendEmail } from '../../lib/email';
import { prisma } from '../../lib/prisma';
import {
  CODE_MAX_ATTEMPTS,
  CODE_PURPOSE,
  CODE_RESEND_COOLDOWN_MS,
  CODE_TTL_MS,
  RESET_TOKEN_TTL_MS,
  SMS_PURPOSE,
  TCodePurpose,
} from './auth.constant';
import { consumeResetToken, createResetToken, resetLink, revokeResetTokens } from './auth.resetLink';
import { answerSmsChallenge, checkSmsCode, openSmsChallenge, sendSmsCode, smsConfigured } from './auth.sms';
import { TSocialIdentity, verifyAppleIdToken, verifyGoogleIdToken } from './auth.social';
import { adminSessionValid, enableTwoFactor, setupTwoFactor, startTwoFactor, verifyTwoFactor } from './auth.twoFactor';
import { accessFor, assertCreatorAccess } from '../CreatorAccess/creatorAccess.service';
import { getArea } from '../SignupArea/signupArea.service';
import {
  checkHandleRules,
  codeMatches,
  createAccessToken,
  createRefreshJwt,
  generateCode,
  hashCode,
  isAdult,
  isPlaceholderHandle,
  normalizeHandle,
  parseDateOnly,
  placeholderHandle,
  sha256,
  verifyToken,
} from './auth.utils';

type TUser = {
  id: string;
  email: string;
  passwordHash: string | null;
  handle: string;
  displayName: string | null;
  avatarUrl: string | null;
  role: string;
  emailVerifiedAt: Date | null;
  birthday: Date | null;
  acceptedTermsAt: Date | null;
  termsVersion: string | null;
  deletedAt: Date | null;
  suspendedAt: Date | null;
  phone?: string | null;
  phoneVerifiedAt?: Date | null;
  marketingOptIn?: boolean;
};

const hashPassword = (password: string) =>
  bcryptJs.hash(password, Number(config.bcrypt_salt_rounds));

export const toPublicUser = (u: TUser) => {
  const needsHandle = isPlaceholderHandle(u.handle);
  return {
    id: u.id,
    email: u.email,
    handle: needsHandle ? null : u.handle,
    displayName: u.displayName,
    avatarUrl: u.avatarUrl,
    role: u.role,
    emailVerified: !!u.emailVerifiedAt,
    /** False for Apple and Google accounts: they confirm account deletion with an email code. */
    hasPassword: !!u.passwordHash,
    phone: u.phone ?? null,
    phoneVerified: !!u.phone && !!u.phoneVerifiedAt,
    marketingOptIn: !!u.marketingOptIn,
    termsVersion: u.termsVersion,
    acceptedTermsAt: u.acceptedTermsAt,
    onboarding: {
      needsHandle,
      needsBirthday: !u.birthday,
      needsTerms: !u.acceptedTermsAt,
    },
  };
};

// ---------------- Codes ----------------

const CODE_SUBJECT: Record<TCodePurpose, string> = {
  VERIFY_EMAIL: 'Your Makora verification code',
  RESET_PASSWORD: 'Reset your Makora password',
  DELETE_ACCOUNT: 'Your code to delete your Makora account',
};

const escapeHtml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** The reset email: the link first (like the design), the 6-digit code as the fallback inside the app. */
const resetEmail = (link: string, code: string) => {
  const linkMinutes = RESET_TOKEN_TTL_MS / 60000;
  const codeMinutes = CODE_TTL_MS / 60000;
  const href = escapeHtml(link);
  return {
    text:
      `Reset your Makora password with this link:\n${link}\n\n` +
      `The link works once and expires in ${linkMinutes} minutes.\n\n` +
      `Or enter this code in the app: ${code}. It expires in ${codeMinutes} minutes.\n\n` +
      'If you did not ask for it, ignore this email. Your password stays the same.',
    html:
      '<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1F2A24">' +
      '<p>Tap the button to choose a new Makora password.</p>' +
      `<p><a href="${href}" style="display:inline-block;background:#24493B;color:#FFFFFF;text-decoration:none;padding:12px 24px;border-radius:999px">Reset password</a></p>` +
      `<p>The link works once and expires in ${linkMinutes} minutes.</p>` +
      `<p>Or enter this code in the app: <strong>${code}</strong>. It expires in ${codeMinutes} minutes.</p>` +
      '<p>If you did not ask for it, ignore this email. Your password stays the same.</p>' +
      `<p style="font-size:13px;color:#6B756F">Button not working? Copy this address into your browser:<br>${href}</p>` +
      '</div>',
  };
};

/** `resetUserId` is given for RESET_PASSWORD: the same email then also carries a reset link. */
export const issueCode = async (email: string, purpose: TCodePurpose, resetUserId?: string): Promise<boolean> => {
  const latest = await prisma.authCode.findFirst({
    where: { email, purpose, usedAt: null },
    orderBy: { createdAt: 'desc' },
  });
  if (latest && Date.now() - latest.createdAt.getTime() < CODE_RESEND_COOLDOWN_MS) {
    throw new AppError(httpStatus.TOO_MANY_REQUESTS, 'Please wait a minute before asking for a new code.');
  }
  // Only the newest code works.
  await prisma.authCode.updateMany({
    where: { email, purpose, usedAt: null },
    data: { usedAt: new Date() },
  });
  const code = generateCode();
  const row = await prisma.authCode.create({
    data: {
      email,
      purpose,
      codeHash: hashCode(email, code),
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    },
  });
  // A newer request closes the older links, like it closes the older codes above.
  const body =
    purpose === CODE_PURPOSE.resetPassword && resetUserId
      ? resetEmail(resetLink(await createResetToken(resetUserId)), code)
      : purpose === CODE_PURPOSE.deleteAccount
        ? { text: `Your code to delete your Makora account is ${code}. It expires in ${CODE_TTL_MS / 60000} minutes. If you did not ask for it, do not share it and ignore this email. Your account stays open.` }
        : { text: `Your code is ${code}. It expires in ${CODE_TTL_MS / 60000} minutes. If you did not ask for it, ignore this email.` };
  let sent = false;
  try {
    sent = (await sendEmail({ to: email, subject: CODE_SUBJECT[purpose], ...body })) !== false;
  } catch {
    // sendEmail has already logged why.
  }
  // Nothing arrived, so this code must not hold back the next try with the resend wait.
  if (!sent) await prisma.authCode.update({ where: { id: row.id }, data: { usedAt: new Date() } });
  return sent;
};

/** Checks a code and marks it used. Wrong guesses count toward the limit. */
export const consumeCode = async (email: string, purpose: TCodePurpose, code: string) => {
  const row = await prisma.authCode.findFirst({
    where: { email, purpose, usedAt: null },
    orderBy: { createdAt: 'desc' },
  });
  if (!row) throw new AppError(httpStatus.BAD_REQUEST, 'Code is invalid or expired.');
  if (row.expiresAt.getTime() <= Date.now()) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Code has expired. Ask for a new one.');
  }
  if (row.attempts >= CODE_MAX_ATTEMPTS) {
    throw new AppError(httpStatus.TOO_MANY_REQUESTS, 'Too many attempts. Ask for a new code.');
  }
  if (!codeMatches(email, code, row.codeHash)) {
    await prisma.authCode.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
    throw new AppError(httpStatus.BAD_REQUEST, 'Code is invalid or expired.');
  }
  // Conditional update so the same code cannot be used twice in parallel.
  const { count } = await prisma.authCode.updateMany({
    where: { id: row.id, usedAt: null },
    data: { usedAt: new Date() },
  });
  if (count !== 1) throw new AppError(httpStatus.BAD_REQUEST, 'Code is invalid or expired.');
};

// ---------------- Sessions ----------------

const refreshExpiry = (token: string) => {
  const decoded = jwt.decode(token) as { exp?: number } | null;
  return new Date((decoded?.exp ?? Math.floor(Date.now() / 1000) + 30 * 86400) * 1000);
};

const assertNotSuspended = (user: TUser) => {
  if (user.suspendedAt) {
    throw codedError(httpStatus.FORBIDDEN, 'Your account is suspended. Contact Makora support.', 'ACCOUNT_SUSPENDED');
  }
};

const adminLoginOnly = () =>
  codedError(httpStatus.FORBIDDEN, 'Admin accounts log in with a password and an authenticator code.', 'ADMIN_LOGIN_ONLY');

/** `mfa` comes from the two-step login or from the admin session being refreshed, never from anywhere else. */
const issueSession = async (user: TUser, familyId: string = crypto.randomUUID(), mfa?: number) => {
  // Every way in ends here: password, Apple, Google and email code. Refresh is refused before this.
  assertNotSuspended(user);
  const isAdmin = user.role === 'ADMIN';
  if (isAdmin && !(await adminSessionValid(user.email, mfa))) throw adminLoginOnly();
  const stamp = isAdmin ? { mfa } : {};
  const jti = crypto.randomUUID();
  const refreshToken = createRefreshJwt({ sub: user.id, jti, fam: familyId, ...stamp });
  await prisma.refreshToken.create({
    data: {
      id: jti,
      userId: user.id,
      familyId,
      tokenHash: sha256(refreshToken),
      expiresAt: refreshExpiry(refreshToken),
    },
  });
  const accessToken = createAccessToken({ id: user.id, email: user.email, role: user.role, ...stamp });
  return { accessToken, refreshToken, user: toPublicUser(user) };
};

const unauthorized = () =>
  new AppError(httpStatus.UNAUTHORIZED, 'Session expired. Please log in again.');

const revokeFamily = (familyId: string) =>
  prisma.refreshToken.updateMany({
    where: { familyId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

// A page reload or a dropped connection can lose the answer that carried the new token, so the
// client honestly sends the old one again. That is accepted for a short time.
const REUSE_GRACE_MS = 30_000;

/**
 * True when the token was replaced moments ago and its session is still open. Logout, suspension and
 * detected theft close every token of the session, so they never pass.
 */
const replacedJustNow = async (id: string, familyId: string): Promise<boolean> => {
  // The request that replaces the token may still be saving the new one: look again for a moment.
  for (let i = 0; i < 5; i++) {
    const row = await prisma.refreshToken.findUnique({ where: { id } });
    if (!row?.revokedAt || Date.now() - row.revokedAt.getTime() > REUSE_GRACE_MS) return false;
    if (await prisma.refreshToken.findFirst({ where: { familyId, revokedAt: null } })) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

const refreshSession = async (token: string | undefined) => {
  if (!token) throw unauthorized();
  let decoded;
  try {
    decoded = verifyToken(token, config.jwt_refresh_secret as string);
  } catch {
    throw unauthorized();
  }
  const { jti, fam, sub, mfa } = decoded as { jti?: string; fam?: string; sub?: string; mfa?: number };
  if (!jti || !fam || !sub) throw unauthorized();

  const row = await prisma.refreshToken.findUnique({ where: { id: jti } });
  if (!row || row.tokenHash !== sha256(token) || row.userId !== sub) throw unauthorized();
  if (row.expiresAt.getTime() <= Date.now()) throw unauthorized();

  const { count } = await prisma.refreshToken.updateMany({
    where: { id: jti, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (count !== 1 && !(await replacedJustNow(jti, row.familyId))) {
    // A token used long ago came back: someone may have stolen it. End the whole chain.
    await revokeFamily(row.familyId);
    throw unauthorized();
  }

  const user = (await prisma.user.findUnique({ where: { id: sub } })) as TUser | null;
  if (!user || user.deletedAt || user.suspendedAt) throw unauthorized();
  if (user.role === 'ADMIN' && !(await adminSessionValid(user.email, mfa))) {
    // Two-step login was reset, the login was removed, or the session is from before the person became staff.
    await revokeFamily(row.familyId);
    throw unauthorized();
  }
  return issueSession(user, row.familyId, mfa);
};

const logout = async (token: string | undefined) => {
  if (!token) return;
  const decoded = jwt.decode(token) as { jti?: string } | null;
  if (!decoded?.jti) return;
  const row = await prisma.refreshToken.findUnique({ where: { id: decoded.jti } });
  if (row && row.tokenHash === sha256(token)) await revokeFamily(row.familyId);
};

// ---------------- Email + password ----------------

const findByEmail = async (email: string) =>
  (await prisma.user.findUnique({ where: { email: email.toLowerCase() } })) as TUser | null;

const signUp = async ({
  email,
  password,
  marketingOptIn,
}: {
  email: string;
  password: string;
  marketingOptIn?: boolean;
}) => {
  const normalized = email.toLowerCase();
  const existing = await findByEmail(normalized);
  if (existing && (existing.emailVerifiedAt || existing.deletedAt || existing.role === 'ADMIN')) {
    throw new AppError(httpStatus.CONFLICT, 'An account with this email already exists.');
  }
  const passwordHash = await hashPassword(password);
  // "Send me launch news" is off unless the box was ticked. The time is the proof of consent.
  const news = { marketingOptIn: !!marketingOptIn, marketingOptInAt: marketingOptIn ? new Date() : null };
  if (existing) {
    await prisma.user.update({ where: { id: existing.id }, data: { passwordHash, ...news } });
  } else {
    await prisma.user.create({
      data: { email: normalized, passwordHash, handle: placeholderHandle(), ...news },
    });
  }
  // The account is saved by now, so a failed email must not fail the sign up: the app offers Resend.
  const emailSent = await issueCode(normalized, CODE_PURPOSE.verifyEmail);
  return { email: normalized, emailSent };
};

const verifyEmail = async ({ email, code }: { email: string; code: string }) => {
  const normalized = email.toLowerCase();
  const user = await findByEmail(normalized);
  if (!user || user.deletedAt) throw new AppError(httpStatus.BAD_REQUEST, 'Code is invalid or expired.');
  await consumeCode(normalized, CODE_PURPOSE.verifyEmail, code);
  const updated = (await prisma.user.update({
    where: { id: user.id },
    data: { emailVerifiedAt: user.emailVerifiedAt ?? new Date() },
  })) as TUser;
  return issueSession(updated);
};

const resendCode = async ({ email, purpose }: { email: string; purpose: TCodePurpose }) => {
  const normalized = email.toLowerCase();
  const user = await findByEmail(normalized);
  // Same answer either way so the endpoint does not reveal who has an account.
  if (!user || user.deletedAt) return;
  if (purpose === CODE_PURPOSE.verifyEmail && user.emailVerifiedAt) return;
  if (!(await issueCode(normalized, purpose, user.id))) throw new Error('Email send failed');
};

const login = async ({ email, password }: { email: string; password: string }) => {
  const user = await findByEmail(email);
  const ok =
    !!user && !user.deletedAt && !!user.passwordHash &&
    (await bcryptJs.compare(password, user.passwordHash));
  if (!user || !ok) throw new AppError(httpStatus.UNAUTHORIZED, 'Email or password is wrong.');
  if (!user.emailVerifiedAt) {
    throw new AppError(httpStatus.FORBIDDEN, 'Please verify your email first.');
  }
  if (user.role !== 'ADMIN') return issueSession(user);
  assertNotSuspended(user);
  const challenge = await startTwoFactor(user);
  if (!challenge) throw new AppError(httpStatus.UNAUTHORIZED, 'Email or password is wrong.');
  return challenge;
};

const twoFactorEnable = async ({ challengeToken, code }: { challengeToken: string; code: string }) => {
  const { user, mfa, recoveryCodes } = await enableTwoFactor(challengeToken, code);
  return { ...(await issueSession(user, undefined, mfa)), recoveryCodes };
};

const twoFactorVerify = async ({ challengeToken, code }: { challengeToken: string; code: string }) => {
  const { user, mfa } = await verifyTwoFactor(challengeToken, code);
  return issueSession(user, undefined, mfa);
};

const forgotPassword = async ({ email }: { email: string }) => {
  try {
    await resendCode({ email, purpose: CODE_PURPOSE.resetPassword });
  } catch (err) {
    // "Wait a minute" is only ever said for a real account, so here it would tell who has one.
    if (err instanceof AppError && err.statusCode === httpStatus.TOO_MANY_REQUESTS) return;
    throw err;
  }
};

/** Saves the new password and closes everything that could still get into the account. */
const applyNewPassword = async (user: TUser, password: string) => {
  await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordHash: await hashPassword(password),
      emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
    },
  });
  const now = new Date();
  // Log out every device.
  await prisma.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } });
  // The other half of the same email (code or link) and any older ones stop working too.
  await revokeResetTokens(user.id);
  await prisma.authCode.updateMany({
    where: { email: user.email, purpose: CODE_PURPOSE.resetPassword, usedAt: null },
    data: { usedAt: now },
  });
};

const resetPassword = async ({
  email,
  code,
  password,
}: {
  email: string;
  code: string;
  password: string;
}) => {
  const normalized = email.toLowerCase();
  const user = await findByEmail(normalized);
  if (!user || user.deletedAt) throw new AppError(httpStatus.BAD_REQUEST, 'Code is invalid or expired.');
  await consumeCode(normalized, CODE_PURPOSE.resetPassword, code);
  await applyNewPassword(user, password);
};

const resetPasswordWithToken = async ({ token, password }: { token: string; password: string }) => {
  const userId = await consumeResetToken(token);
  const user = (await prisma.user.findUnique({ where: { id: userId } })) as TUser | null;
  if (!user || user.deletedAt) {
    throw new AppError(httpStatus.BAD_REQUEST, 'This link is invalid or has expired. Ask for a new one.');
  }
  await applyNewPassword(user, password);
};

// ---------------- Text codes (Twilio Verify) ----------------

const authConfig = () => ({ smsLogin: smsConfigured() });

const smsOff = () => new AppError(httpStatus.NOT_FOUND, 'Text codes are not available.');

/** Only a number that its owner proved with a text code, on an account that may log in this way. */
const findSmsLoginUser = async (phone: string) => {
  const user = (await prisma.user.findUnique({ where: { phone } })) as TUser | null;
  if (!user || !user.phoneVerifiedAt || user.deletedAt || user.suspendedAt || user.role === 'ADMIN') return null;
  return user;
};

const smsLoginStart = async ({ phone }: { phone: string }, ip?: string) => {
  if (!smsConfigured()) throw smsOff();
  await openSmsChallenge(phone, SMS_PURPOSE.login, ip);
  // The answer is the same with or without an account. A text is sent only to a known number,
  // and the answer does not wait for Twilio, so its timing tells nothing either.
  if (await findSmsLoginUser(phone)) void sendSmsCode(phone);
};

const smsLoginVerify = async ({ phone, code }: { phone: string; code: string }) => {
  if (!smsConfigured()) throw smsOff();
  let user: TUser | null = null;
  await answerSmsChallenge(phone, SMS_PURPOSE.login, async () => {
    user = await findSmsLoginUser(phone);
    return !!user && (await checkSmsCode(phone, code));
  });
  return issueSession(user as unknown as TUser);
};

/** A signed-in person adds their mobile number. It counts only after the code is confirmed. */
const phoneStart = async (userId: string, { phone }: { phone: string }, ip?: string) => {
  if (!smsConfigured()) throw smsOff();
  await getUser(userId);
  await openSmsChallenge(phone, SMS_PURPOSE.verifyPhone, ip);
  if (!(await sendSmsCode(phone))) {
    throw new AppError(httpStatus.BAD_GATEWAY, 'We could not text this number. Check it and try again.');
  }
};

const phoneVerify = async (userId: string, { phone, code }: { phone: string; code: string }) => {
  if (!smsConfigured()) throw smsOff();
  await getUser(userId);
  await answerSmsChallenge(phone, SMS_PURPOSE.verifyPhone, () => checkSmsCode(phone, code));
  // Whoever holds the number now owns it: it leaves any other account (numbers get reassigned).
  const [, user] = await prisma.$transaction([
    prisma.user.updateMany({ where: { phone, id: { not: userId } }, data: { phone: null, phoneVerifiedAt: null } }),
    prisma.user.update({ where: { id: userId }, data: { phone, phoneVerifiedAt: new Date() } }),
  ]);
  return toPublicUser(user as TUser);
};

const removePhone = async (userId: string) => {
  await getUser(userId);
  const user = (await prisma.user.update({
    where: { id: userId },
    data: { phone: null, phoneVerifiedAt: null },
  })) as TUser;
  return toPublicUser(user);
};

// ---------------- Apple / Google ----------------

const socialSignIn = async (provider: 'apple' | 'google', identity: TSocialIdentity) => {
  const subField = provider === 'apple' ? 'appleSub' : 'googleSub';
  let user = (await prisma.user.findUnique({
    where: { [subField]: identity.sub } as { appleSub: string },
  })) as TUser | null;
  let isNew = false;

  if (!user) {
    if (!identity.email || !identity.emailVerified) {
      throw new AppError(httpStatus.BAD_REQUEST, 'A verified email is needed to sign in.');
    }
    const byEmail = await findByEmail(identity.email);
    if (byEmail) {
      // Refused before anything is linked to the account.
      if (byEmail.role === 'ADMIN') throw adminLoginOnly();
      user = (await prisma.user.update({
        where: { id: byEmail.id },
        data: { [subField]: identity.sub, emailVerifiedAt: byEmail.emailVerifiedAt ?? new Date() },
      })) as TUser;
    } else {
      user = (await prisma.user.create({
        data: {
          email: identity.email,
          handle: placeholderHandle(),
          emailVerifiedAt: new Date(),
          [subField]: identity.sub,
        },
      })) as TUser;
      isNew = true;
    }
  }
  if (user.deletedAt) throw new AppError(httpStatus.FORBIDDEN, 'This account was deleted.');
  return { ...(await issueSession(user)), isNew };
};

const appleSignIn = async ({ idToken, nonce }: { idToken: string; nonce?: string }) =>
  socialSignIn('apple', await verifyAppleIdToken(idToken, nonce));

const googleSignIn = async ({ idToken }: { idToken: string }) =>
  socialSignIn('google', await verifyGoogleIdToken(idToken));

// ---------------- Profile basics ----------------

const getUser = async (userId: string) => {
  const user = (await prisma.user.findUnique({ where: { id: userId } })) as TUser | null;
  if (!user || user.deletedAt) throw new AppError(httpStatus.NOT_FOUND, 'User not found.');
  return user;
};

const me = async (userId: string) => {
  const user = toPublicUser(await getUser(userId));
  const [creatorAccess, signupArea] = await Promise.all([accessFor(userId), getArea(userId)]);
  return { ...user, onboarding: { ...user.onboarding, needsArea: !signupArea.allowed && !signupArea.creator }, creatorAccess, signupArea };
};

const suggestHandles = async (base: string) => {
  const stem = base.replace(/[^a-z0-9._]/g, '').replace(/^\.+|\.+$/g, '').slice(0, 15) || 'user';
  const candidates = [
    `${stem}_`,
    `${stem}.co`,
    ...Array.from({ length: 4 }, () => `${stem}${crypto.randomInt(10, 9999)}`),
  ].filter((h) => checkHandleRules(h).ok);
  const taken = (await prisma.user.findMany({
    where: { handle: { in: candidates } },
    select: { handle: true },
  })) as { handle: string }[];
  const takenSet = new Set(taken.map((t) => t.handle));
  return candidates.filter((h) => !takenSet.has(h)).slice(0, 3);
};

const checkHandle = async (raw: string, userId?: string) => {
  const handle = normalizeHandle(raw);
  const rules = checkHandleRules(handle);
  if (!rules.ok) return { handle, available: false, reason: rules.reason, suggestions: [] as string[] };
  const owner = (await prisma.user.findUnique({ where: { handle } })) as TUser | null;
  if (owner && owner.id !== userId) {
    return { handle, available: false, reason: 'This handle is taken.', suggestions: await suggestHandles(handle) };
  }
  return { handle, available: true, reason: null, suggestions: [] as string[] };
};

const setHandle = async (userId: string, raw: string) => {
  const result = await checkHandle(raw, userId);
  if (!result.available) {
    const status = result.reason === 'This handle is taken.' ? httpStatus.CONFLICT : httpStatus.BAD_REQUEST;
    throw new AppError(status, result.reason as string);
  }
  await getUser(userId);
  const user = (await prisma.user.update({ where: { id: userId }, data: { handle: result.handle, handleSetAt: new Date() } })) as TUser;
  return toPublicUser(user);
};

const setRole = async (userId: string, role: 'CLIENT' | 'CREATOR' | 'BOTH') => {
  const current = await getUser(userId);
  if (current.role === 'ADMIN') throw new AppError(httpStatus.FORBIDDEN, 'Admin role cannot be changed here.');
  // ADR-0012: becoming a creator needs an access code or an approved request.
  if (role !== 'CLIENT') await assertCreatorAccess(userId);
  const user = (await prisma.user.update({ where: { id: userId }, data: { role } })) as TUser;
  return toPublicUser(user);
};

const setBirthday = async (userId: string, birthday: string) => {
  const date = parseDateOnly(birthday);
  if (!date || date.getTime() > Date.now()) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Enter a valid date of birth.');
  }
  if (!isAdult(date)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You must be 18 or older to use Makora.');
  }
  const current = await getUser(userId);
  if (current.birthday && current.birthday.getTime() !== date.getTime()) {
    throw new AppError(httpStatus.CONFLICT, 'Date of birth is already set. Contact support to change it.');
  }
  const user = (await prisma.user.update({ where: { id: userId }, data: { birthday: date } })) as TUser;
  return toPublicUser(user);
};

const acceptTerms = async (userId: string, termsVersion: string) => {
  await getUser(userId);
  const user = (await prisma.user.update({
    where: { id: userId },
    data: { termsVersion, acceptedTermsAt: new Date() },
  })) as TUser;
  return toPublicUser(user);
};

export const AuthServices = {
  signUp,
  verifyEmail,
  resendCode,
  login,
  setupTwoFactor,
  twoFactorEnable,
  twoFactorVerify,
  forgotPassword,
  resetPassword,
  resetPasswordWithToken,
  authConfig,
  smsLoginStart,
  smsLoginVerify,
  phoneStart,
  phoneVerify,
  removePhone,
  appleSignIn,
  googleSignIn,
  refreshSession,
  logout,
  me,
  checkHandle,
  setHandle,
  setRole,
  setBirthday,
  acceptTerms,
};
