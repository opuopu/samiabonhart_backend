import httpStatus from 'http-status';
import type { CreatorProfile } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { ruleBool } from '../../lib/ruleNumber';
import { tell } from '../../lib/tell';
import { notifyCreatorJoined } from '../Discovery/discovery.emptyState';
import { ensureReferralCode } from '../Referral/referral.code';
import { refreshTrusted } from '../Trusted/trusted.service';
import { isLive, OPENING_SETTLED, TLiveFields } from './creatorLive';

// What an approval does, for an admin decision and for creators approved on submit (ADR-0024, ADR-0025).

/**
 * Agency creators become Featured on approval, with no end date (ADR-0013).
 * Approved while their city is open: there is no opening to tell them about, also after Off and On (ADR-0025).
 */
export const approvalData = (creator: { featured: boolean; marketOpen: boolean }, agency: boolean, now = new Date()) => ({
  status: 'APPROVED' as const,
  declineReason: null,
  declinedAt: null,
  ...(agency && !creator.featured ? { featured: true, featuredAt: now } : {}),
  ...(creator.marketOpen ? { openToldAt: OPENING_SETTLED } : {}),
});

/** Run after the approval is saved. */
export async function afterApproval(creator: { id: string; userId: string; displayName: string } & TLiveFields) {
  const creatorId = creator.id;
  await refreshTrusted(creatorId);
  // The approval stands if this fails: the code is then made when the creator first opens it (ADR-0021).
  await ensureReferralCode(creator).catch((err) => logger.warn({ err, creatorId }, 'referral code not created yet'));
  void notifyCreatorJoined(creator.userId);
  const next = isLive({ ...creator, status: 'APPROVED' })
    ? 'You are live and can take bookings.'
    : 'Open the app to see what is left before you go live.';
  tell(creator.userId, 'access.creator_approved', { creatorId }, 'Approved. Welcome to Makora', `Your creator profile was approved. ${next}`);
}

export type TAutoApproveReason = 'AGENCY' | 'PERSONAL' | 'RULE';

type TReviewFields = Pick<CreatorProfile, 'status' | 'declinedAt' | 'declineReason'>;

/** Only a first submit can skip the review. */
export const canSkipReview = (c: TReviewFields) => c.status === 'DRAFT' && !c.declinedAt && !c.declineReason;

/**
 * Why a first submit needs no review: any used code, or the CREATOR_AUTO_APPROVE rule for creators without one.
 * Null means an admin looks at it. Someone who was declined or asked for more, or who left (a suspended creator can leave too),
 * always goes to an admin.
 */
export async function autoApproveReason(creator: TReviewFields & { userId: string }): Promise<TAutoApproveReason | null> {
  if (!canSkipReview(creator)) return null;
  const redemption = await prisma.creatorAccessRedemption.findUnique({
    where: { userId: creator.userId },
    select: { code: { select: { kind: true } } },
  });
  if (redemption) return redemption.code.kind;
  return (await ruleBool('CREATOR_AUTO_APPROVE')) ? 'RULE' : null;
}

export async function autoApprove<T extends CreatorProfile>(creator: T, reason: TAutoApproveReason) {
  const data = approvalData(creator, reason === 'AGENCY');
  await prisma.$transaction(async (tx) => {
    // Only moves on from the status we read, so two taps cannot both approve.
    const moved = await tx.creatorProfile.updateMany({ where: { id: creator.id, status: creator.status, declinedAt: null }, data });
    if (moved.count === 0) throw new AppError(httpStatus.CONFLICT, 'Your profile changed. Please try again.');
    await tx.auditLog.create({
      data: { adminId: null, action: 'CREATOR_AUTO_APPROVED', target: `creator:${creator.id}`, meta: { userId: creator.userId, reason, featured: 'featured' in data } },
    });
  });
  await afterApproval(creator);
  return { ...creator, ...data };
}
