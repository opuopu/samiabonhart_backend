import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { idStatusOf } from '../../lib/idVerified';
import { prisma } from '../../lib/prisma';
import { missingFor, SUBMIT_NEEDS } from '../CreatorSetup/creatorSetup.readiness';
import { isAreaLimited } from '../SignupArea/signupArea.service';
import { marketOf } from '../SignupArea/signupArea.rules';
import { canSkipReview, TAutoApproveReason } from './creatorApproval';
import { isLive } from './creatorLive';

// "Go live" screen of a creator (ADR-0025).

type TApprovedBy = 'REVIEW' | TAutoApproveReason;

/** Read from the audit log: the newest approval counts. */
async function approvedBy(creatorId: string): Promise<TApprovedBy> {
  const last = await prisma.auditLog.findFirst({
    where: { target: `creator:${creatorId}`, action: { in: ['CREATOR_AUTO_APPROVED', 'CREATOR_APPROVE'] } },
    orderBy: { at: 'desc' },
    select: { action: true, meta: true },
  });
  if (last?.action !== 'CREATOR_AUTO_APPROVED') return 'REVIEW';
  // Before reasons were saved, only agency creators were approved this way.
  return (last.meta as { reason?: TAutoApproveReason } | null)?.reason ?? 'AGENCY';
}

export async function getGoLive(userId: string) {
  const [user, creator, redemption, cities, limited, { readiness, missing }] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { idStatus: true, blueCheck: true, lat: true, lng: true, homeCity: true } }),
    prisma.creatorProfile.findUnique({ where: { userId } }),
    prisma.creatorAccessRedemption.findUnique({ where: { userId }, select: { code: { select: { code: true } } } }),
    prisma.city.findMany({ select: { name: true, label: true, lat: true, lng: true, signupRadiusMi: true, signupOpen: true } }),
    isAreaLimited(),
    missingFor(userId, SUBMIT_NEEDS),
  ]);
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');

  const city = creator?.city?.trim() || user.homeCity?.trim() || null;
  const market = marketOf({ lat: user.lat, lng: user.lng, homeCity: city }, cities);
  const idStatus = idStatusOf(user);
  const approved = creator?.status === 'APPROVED';
  const live = !!creator && isLive({ ...creator, idStatus });
  const open = creator ? creator.marketOpen : !limited || !!market?.signupOpen;
  return {
    /** A code holder without a profile yet has a draft; null for someone who has neither. */
    status: creator?.status ?? (redemption ? ('DRAFT' as const) : null),
    live,
    /** Told that their city opened, and not live since. 0 is OPENING_SETTLED: nothing to announce. */
    justOpened: !!creator?.openToldAt?.getTime() && open && !live,
    approvedBy: creator && approved ? await approvedBy(creator.id) : null,
    /** Null when the code cannot skip the review any more: declined, asked for more, or left and came back. */
    code: !creator || approved || canSkipReview(creator) ? redemption?.code.code ?? null : null,
    market: { name: market ? market.label?.trim() || market.name : city, open },
    notifyOnOpen: creator?.notifyOnOpen ?? true,
    steps: {
      profile: !!creator && missing.every((k) => k === 'portfolio'),
      samples: readiness.portfolioCount >= readiness.portfolioMin,
      approved,
      id: idStatus === 'VERIFIED',
      payout: creator?.payoutReady === true,
    },
    sampleCount: readiness.portfolioCount,
    samplesNeeded: readiness.portfolioMin,
    idStatus,
  };
}

/** Tell me when my city opens. Answers with the whole screen. */
export async function setNotifyOnOpen(userId: string, on: boolean) {
  const saved = await prisma.creatorProfile.updateMany({ where: { userId }, data: { notifyOnOpen: on } });
  if (saved.count === 0) throw new AppError(httpStatus.NOT_FOUND, 'You do not have a creator profile yet');
  return getGoLive(userId);
}
