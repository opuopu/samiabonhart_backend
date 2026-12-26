import crypto from 'crypto';
import httpStatus from 'http-status';
import config from '../../config';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { RESET_TOKEN_BYTES, RESET_TOKEN_TTL_MS } from './auth.constant';
import { sha256 } from './auth.utils';

// Password reset links. The token is 32 random bytes, so a plain SHA-256 is enough to keep it
// safe in the table: it cannot be guessed, and the hash cannot be turned back into the token.

const invalid = () =>
  new AppError(httpStatus.BAD_REQUEST, 'This link is invalid or has expired. Ask for a new one.');

/** Closes every reset link of the account that is still open. */
export const revokeResetTokens = (userId: string) =>
  prisma.passwordResetToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: new Date() } });

/** Makes a new link token. Older links of the same account stop working. Only the hash is saved. */
export const createResetToken = async (userId: string): Promise<string> => {
  await revokeResetTokens(userId);
  const token = crypto.randomBytes(RESET_TOKEN_BYTES).toString('base64url');
  await prisma.passwordResetToken.create({
    data: { userId, tokenHash: sha256(token), expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS) },
  });
  return token;
};

/** The address in the email: the website's reset page (the app opens it when it is installed). */
export const resetLink = (token: string) => `${config.site_url}/reset-password?token=${encodeURIComponent(token)}`;

/** Checks a link token and marks it used. Answers the account id. The same answer for every failure. */
export const consumeResetToken = async (token: string): Promise<string> => {
  const row = await prisma.passwordResetToken.findUnique({ where: { tokenHash: sha256(token) } });
  if (!row || row.usedAt || row.expiresAt.getTime() <= Date.now()) throw invalid();
  // Conditional update so the same link cannot be used twice in parallel.
  const { count } = await prisma.passwordResetToken.updateMany({
    where: { id: row.id, usedAt: null },
    data: { usedAt: new Date() },
  });
  if (count !== 1) throw invalid();
  return row.userId;
};
