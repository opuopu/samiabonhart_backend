import { settleOpening } from '../CreatorProfile/creatorLive';
import { notifyCreatorJoined } from '../Discovery/discovery.emptyState';
import { Buffer } from 'buffer';
import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { idStatusOf, isIdVerified, TIdStatus as TUserIdStatus } from '../../lib/idVerified';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { onceForEvent } from '../../lib/webhookEvent';
import {
  FAIL_REASONS,
  PERSONA_EVENT_MAP,
  PERSONA_STATUS_MAP,
  TERMINAL,
  TVerificationStatus,
} from './verification.constant';
import { PersonaClient, verifyPersonaSignature } from './verification.persona';

/** Status the app shows (ADR-0003). */
export const PUBLIC_STATUS: Record<TUserIdStatus, string> = {
  NONE: 'NOT_STARTED',
  PENDING: 'IN_REVIEW',
  VERIFIED: 'VERIFIED',
  FAILED: 'NEEDS_RETRY',
};

/** Maps a Persona inquiry status (or event name as fallback) to our status. */
export function mapPersonaStatus(
  inquiryStatus: string | undefined,
  eventName?: string,
): TVerificationStatus | null {
  const key = (inquiryStatus ?? '').toLowerCase().replace(/-/g, '_');
  if (key in PERSONA_STATUS_MAP) return PERSONA_STATUS_MAP[key as keyof typeof PERSONA_STATUS_MAP];
  const fromEvent = eventName ? PERSONA_EVENT_MAP[eventName] : undefined;
  return fromEvent ? PERSONA_STATUS_MAP[fromEvent] : null;
}

/** Status never moves backwards (late events); after a decision only approve/decline can change it. */
export function nextVerificationStatus(
  current: TVerificationStatus,
  incoming: TVerificationStatus,
): TVerificationStatus {
  const rank = (s: TVerificationStatus) => (TERMINAL.includes(s) ? 2 : s === 'PENDING' ? 1 : 0);
  if (rank(incoming) < rank(current)) return current;
  if (rank(current) === 2 && incoming !== 'APPROVED' && incoming !== 'DECLINED') return current;
  return incoming;
}

/** User-level id status for a verification status; null = leave unchanged. */
export function userIdStatusFor(status: TVerificationStatus): TUserIdStatus | null {
  switch (status) {
    case 'APPROVED':
      return 'VERIFIED';
    case 'PENDING':
      return 'PENDING';
    case 'DECLINED':
    case 'NEEDS_RETRY':
      return 'FAILED';
    case 'EXPIRED':
      return 'NONE';
    default:
      return null;
  }
}

const startSession = async (userId: string) => {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  if (isIdVerified(user)) throw new AppError(httpStatus.CONFLICT, 'You are already verified.');

  const latest = await prisma.idVerification.findFirst({
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });
  if (latest?.status === 'PENDING') {
    throw new AppError(httpStatus.CONFLICT, 'Your ID check is in review.');
  }
  // Re-use an inquiry the user opened but did not finish.
  if (latest?.status === 'CREATED') {
    const { sessionToken } = await PersonaClient.resumeInquiry(latest.inquiryId);
    return {
      inquiryId: latest.inquiryId,
      sessionToken: sessionToken ?? null,
      link: PersonaClient.hostedLink(latest.inquiryId, sessionToken),
    };
  }

  const { inquiryId } = await PersonaClient.createInquiry(userId);
  await prisma.idVerification.create({ data: { userId, inquiryId, status: 'CREATED' } });
  return { inquiryId, sessionToken: null, link: PersonaClient.hostedLink(inquiryId) };
};

const getStatus = async (userId: string) => {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  const latest = await prisma.idVerification.findFirst({
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });
  const idStatus = idStatusOf(user);
  return {
    status: PUBLIC_STATUS[idStatus],
    blueCheck: isIdVerified(user),
    reason: idStatus === 'FAILED' ? latest?.failReason ?? FAIL_REASONS.NEEDS_RETRY : null,
    inquiryId: latest?.inquiryId ?? null,
    updatedAt: latest?.updatedAt ?? null,
  };
};

type TWebhookResult = 'updated' | 'duplicate' | 'ignored';

/** Handles a Persona webhook. Throws 401 on a bad signature. Each event id runs once (WebhookEvent). */
const handleWebhook = async (
  rawBody: Buffer | undefined,
  signature: string | undefined,
): Promise<TWebhookResult> => {
  if (!rawBody || !verifyPersonaSignature(rawBody, signature, process.env.PERSONA_WEBHOOK_SECRET)) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid signature');
  }

  type TPersonaEvent = {
    data?: {
      id?: string;
      attributes?: {
        name?: string;
        payload?: { data?: { id?: string; attributes?: { status?: string } } };
      };
    };
  };
  let body: TPersonaEvent;
  try {
    body = JSON.parse(rawBody.toString('utf8')) as TPersonaEvent;
  } catch {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid body');
  }
  const eventId = body?.data?.id;
  const eventName = body?.data?.attributes?.name;
  const inquiry = body?.data?.attributes?.payload?.data;
  const inquiryId = inquiry?.id;
  if (!eventId || !inquiryId) return 'ignored';

  const out = await onceForEvent('persona', eventId, () => applyPersonaEvent(eventId, eventName, inquiry));
  return out.duplicate ? 'duplicate' : out.result;
};

const applyPersonaEvent = async (
  eventId: string,
  eventName: string | undefined,
  inquiry: { id?: string; attributes?: { status?: string } } | undefined,
): Promise<TWebhookResult> => {
  const inquiryId = inquiry?.id as string;
  const incoming = mapPersonaStatus(inquiry?.attributes?.status, eventName);
  if (!incoming) return 'ignored';

  const row = await prisma.idVerification.findUnique({ where: { inquiryId } });
  if (!row) {
    logger.warn({ inquiryId, eventId }, 'persona webhook for unknown inquiry');
    return 'ignored';
  }
  if (row.lastEventId === eventId) return 'duplicate';

  const status = nextVerificationStatus(row.status as TVerificationStatus, incoming);
  const failReason = FAIL_REASONS[status] ?? null;

  return prisma.$transaction(async (tx) => {
    // Conditional write: a concurrent replay of the same event updates nothing.
    const res = await tx.idVerification.updateMany({
      where: { id: row.id, OR: [{ lastEventId: null }, { lastEventId: { not: eventId } }] },
      data: { status, failReason, lastEventId: eventId },
    });
    if (res.count === 0) return 'duplicate' as const;

    let userStatus = userIdStatusFor(status);
    if (userStatus && userStatus !== 'VERIFIED') {
      // Keep the blue check if another inquiry of this user was approved.
      const otherApproved = await tx.idVerification.findFirst({
        where: { userId: row.userId, status: 'APPROVED', id: { not: row.id } },
      });
      if (otherApproved) userStatus = null;
    }
    if (userStatus) {
      await tx.user.update({
        where: { id: row.userId },
        data: { idStatus: userStatus, blueCheck: userStatus === 'VERIFIED' },
      });
      if (userStatus !== 'VERIFIED') await settleOpening(tx, { userId: row.userId });
      await tx.creatorProfile.updateMany({
        where: { userId: row.userId },
        data: { idStatus: userStatus },
      });
    }
    return 'updated' as const;
  }).then((out) => {
    if (out === 'updated' && status === 'APPROVED') void notifyCreatorJoined(row.userId);
    // NOTIF-01: tell the user the result once (only when the decision is new).
    if (out === 'updated' && status !== row.status) {
      if (status === 'APPROVED') {
        tell(row.userId, 'verification.result', { status: 'VERIFIED' }, 'ID verified', 'Your ID is verified. You now have the blue check.');
      } else if (status === 'DECLINED' || status === 'NEEDS_RETRY') {
        tell(row.userId, 'verification.result', { status: 'NEEDS_RETRY' }, 'ID check needs another try', failReason ?? FAIL_REASONS.NEEDS_RETRY ?? 'Please try again.');
      }
    }
    return out;
  });
};

export const VerificationService = { startSession, getStatus, handleWebhook };
