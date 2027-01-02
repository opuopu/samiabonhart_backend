import httpStatus from 'http-status';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import { checkContact, contactBlocked } from '../../lib/contactBlocker';
import { recordViolation } from '../Strike/violation.service';

/** The sentences on the app's cancel screen: that is what the app sends and what an admin reads. */
const REASON_TEXT = {
  SICK: 'I’m sick or have an emergency',
  DOUBLE_BOOKED: 'Double booked',
  SAFETY: 'Safety concern',
  CLIENT_ASKED: 'Client asked me to cancel',
  OTHER: 'Something else',
} as const;
export type TCancelReason = keyof typeof REASON_TEXT;

const same = (s: string) => s.trim().replace(/[’‘`]/g, "'").toLowerCase();

/** Any other text counts as OTHER, so no version of the app ever fails to cancel. Null when nothing was sent. */
export function cancelReasonKey(sent: unknown): TCancelReason | null {
  if (sent === null || sent === undefined || sent === '') return null;
  const found = typeof sent === 'string' && (Object.keys(REASON_TEXT) as TCancelReason[]).find((k) => same(REASON_TEXT[k]) === same(sent));
  return found || 'OTHER';
}

/** For the admin. */
export const cancelReasonText = (key: string | null | undefined) => (key ? REASON_TEXT[key as TCancelReason] ?? key : null);

/**
 * What the client reads. A safety concern looks the same as no reason at all: to tell the client could put the creator
 * in danger.
 */
export function cancelNotice(name: string | null | undefined, key?: string | null): string {
  const who = name?.trim() || 'Your creator';
  if (key === 'SICK') return `${who} is sick or has an emergency and had to cancel.`;
  if (key === 'DOUBLE_BOOKED') return `${who} was double booked and had to cancel.`;
  if (key === 'CLIENT_ASKED') return `${who} cancelled and says you asked for it.`;
  return `${who} had to cancel.`;
}

/** Everything is optional: older apps send no body at all. */
export const creatorCancelBody = z
  .object({ reason: z.unknown().transform(cancelReasonKey), note: z.string().trim().max(300).nullish() })
  .default({});
export type TCancelInput = { reason?: TCancelReason | null; note?: string | null };

/** The note goes to the admins only, and still may hold no contact details. */
export async function cleanCancel(userId: string, input: TCancelInput): Promise<{ cancelReason: string | null; cancelNote: string | null }> {
  const check = checkContact(input.note);
  if (check.blocked) {
    await recordViolation(userId, 'NOTE', check.reasons);
    throw new AppError(httpStatus.BAD_REQUEST, contactBlocked('in the note'));
  }
  return { cancelReason: input.reason ?? null, cancelNote: input.note || null };
}
