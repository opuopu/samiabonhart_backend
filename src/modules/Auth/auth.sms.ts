import { Buffer } from 'buffer';
import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import {
  SMS_CODE_TTL_MS,
  SMS_MAX_ATTEMPTS,
  SMS_MAX_PER_IP,
  SMS_MAX_PER_PHONE,
  SMS_RESEND_COOLDOWN_MS,
  SMS_WINDOW_MS,
  TSmsPurpose,
} from './auth.constant';

// Text codes through Twilio Verify. Twilio makes, sends and checks the code, so Makora never
// stores it. Our own table carries the limits: how often a number or an address may ask for a
// text, and how many guesses one text allows.

const env = (name: string) => (process.env[name] ?? '').trim();

/** True when the three Twilio values are set. Without them the feature is off. */
export const smsConfigured = () =>
  !!(env('TWILIO_ACCOUNT_SID') && env('TWILIO_AUTH_TOKEN') && env('TWILIO_VERIFY_SERVICE_SID'));

const twilio = (path: 'Verifications' | 'VerificationCheck', form: Record<string, string>) => {
  const basic = Buffer.from(`${env('TWILIO_ACCOUNT_SID')}:${env('TWILIO_AUTH_TOKEN')}`).toString('base64');
  return fetch(`https://verify.twilio.com/v2/Services/${env('TWILIO_VERIFY_SERVICE_SID')}/${path}`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(10_000),
  });
};

// Logs never carry the full number.
const mask = (phone: string) => `${phone.slice(0, 3)}***${phone.slice(-2)}`;

/** Asks Twilio to text a code. False when it could not. */
export const sendSmsCode = async (phone: string): Promise<boolean> => {
  try {
    const res = await twilio('Verifications', { To: phone, Channel: 'sms' });
    if (!res.ok) {
      // Twilio's own error code (e.g. 60605 country blocked, 60410 fraud block) says what to fix.
      const body = (await res.json().catch(() => ({}))) as { code?: number; message?: string };
      logger.warn({ phone: mask(phone), status: res.status, twilioCode: body.code, twilioMessage: body.message }, 'Twilio Verify refused to send a code');
    }
    return res.ok;
  } catch (err) {
    logger.error({ phone: mask(phone), err: (err as Error).message }, 'Twilio Verify send failed');
    return false;
  }
};

/** Asks Twilio if the code is right. Anything but a clear "approved" is a no. */
export const checkSmsCode = async (phone: string, code: string): Promise<boolean> => {
  try {
    const res = await twilio('VerificationCheck', { To: phone, Code: code });
    if (!res.ok) return false; // 404: no open code for this number
    const body = (await res.json()) as { status?: string };
    return body.status === 'approved';
  } catch (err) {
    logger.error({ phone: mask(phone), err: (err as Error).message }, 'Twilio Verify check failed');
    return false;
  }
};

const tooMany = (message: string) => new AppError(httpStatus.TOO_MANY_REQUESTS, message);
const invalidCode = () => new AppError(httpStatus.BAD_REQUEST, 'Code is invalid or expired.');

/**
 * Records one request for a text and enforces the limits. Runs before anything is known about
 * the number, so a number with an account and a number without one get the same answers.
 */
export const openSmsChallenge = async (phone: string, purpose: TSmsPurpose, ip: string | undefined) => {
  const now = Date.now();
  const since = new Date(now - SMS_WINDOW_MS);
  const latest = await prisma.smsChallenge.findFirst({ where: { phone }, orderBy: { createdAt: 'desc' } });
  if (latest && now - latest.createdAt.getTime() < SMS_RESEND_COOLDOWN_MS) {
    throw tooMany('Please wait a minute before asking for a new code.');
  }
  if ((await prisma.smsChallenge.count({ where: { phone, createdAt: { gte: since } } })) >= SMS_MAX_PER_PHONE) {
    throw tooMany('Too many codes for this number. Try again in an hour.');
  }
  if (ip && (await prisma.smsChallenge.count({ where: { ip, createdAt: { gte: since } } })) >= SMS_MAX_PER_IP) {
    throw tooMany('Too many codes requested. Try again in an hour.');
  }
  // Only the newest request can be answered.
  await prisma.smsChallenge.updateMany({ where: { phone, purpose, usedAt: null }, data: { usedAt: new Date() } });
  await prisma.smsChallenge.create({
    data: { phone, purpose, ip: ip ?? null, expiresAt: new Date(now + SMS_CODE_TTL_MS) },
  });
};

/**
 * Counts one guess against the newest request, then asks `check` if the code is right.
 * The guess is counted first, so parallel guesses cannot go past the limit.
 */
export const answerSmsChallenge = async (
  phone: string,
  purpose: TSmsPurpose,
  check: () => Promise<boolean>,
) => {
  const row = await prisma.smsChallenge.findFirst({
    where: { phone, purpose, usedAt: null },
    orderBy: { createdAt: 'desc' },
  });
  if (!row || row.expiresAt.getTime() <= Date.now()) throw invalidCode();
  const counted = await prisma.smsChallenge.updateMany({
    where: { id: row.id, usedAt: null, attempts: { lt: SMS_MAX_ATTEMPTS } },
    data: { attempts: { increment: 1 } },
  });
  if (counted.count !== 1) throw tooMany('Too many attempts. Ask for a new code.');
  if (!(await check())) throw invalidCode();
  const { count } = await prisma.smsChallenge.updateMany({
    where: { id: row.id, usedAt: null },
    data: { usedAt: new Date() },
  });
  if (count !== 1) throw invalidCode();
};
