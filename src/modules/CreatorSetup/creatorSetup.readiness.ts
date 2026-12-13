import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';

export const CREATOR_NOT_READY = 'CREATOR_NOT_READY';

/** What a creator needs before review and approval (ADR-0014). */
export type Readiness = {
  photo: boolean;
  bio: boolean;
  portfolioCount: number;
  portfolioMin: number;
  id: boolean;
  payout: boolean;
  ready: boolean;
};

export type ReadinessInput = {
  avatarUrl: string | null | undefined;
  bio: string | null | undefined;
  portfolioCount: number;
  idStatus: string | null | undefined;
  blueCheck: boolean | null | undefined;
  payoutReady: boolean | null | undefined;
};

export function readinessOf(i: ReadinessInput, portfolioMin: number): Readiness {
  const r = {
    photo: Boolean(i.avatarUrl && i.avatarUrl.trim()),
    bio: Boolean(i.bio && i.bio.trim()),
    portfolioCount: i.portfolioCount,
    portfolioMin,
    id: i.idStatus === 'VERIFIED' && i.blueCheck === true,
    payout: i.payoutReady === true,
  };
  return { ...r, ready: r.photo && r.bio && r.portfolioCount >= portfolioMin && r.id && r.payout };
}

/** Keys still missing, in checklist order. */
export function missingKeys(r: Readiness): string[] {
  const out: string[] = [];
  if (!r.photo) out.push('photo');
  if (!r.bio) out.push('bio');
  if (r.portfolioCount < r.portfolioMin) out.push('portfolio');
  if (!r.id) out.push('id');
  if (!r.payout) out.push('payout');
  return out;
}

export const portfolioMin = () => ruleNumber('CREATOR_MIN_PORTFOLIO');

/** Readiness of the creator owned by userId. A user with no creator profile is not ready. */
export async function loadReadiness(userId: string): Promise<Readiness> {
  const [user, profile, min] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { avatarUrl: true, idStatus: true, blueCheck: true } }),
    prisma.creatorProfile.findUnique({
      where: { userId },
      select: { bio: true, payoutReady: true, _count: { select: { portfolio: true } } },
    }),
    portfolioMin(),
  ]);
  return readinessOf(
    {
      avatarUrl: user?.avatarUrl,
      bio: profile?.bio,
      portfolioCount: profile?._count?.portfolio ?? 0,
      idStatus: user?.idStatus,
      blueCheck: user?.blueCheck,
      payoutReady: profile?.payoutReady,
    },
    min,
  );
}

/** 422 CREATOR_NOT_READY with the missing keys, unless the creator is ready. */
export async function assertCreatorReady(userId: string): Promise<Readiness> {
  const r = await loadReadiness(userId);
  if (!r.ready) {
    const missing = missingKeys(r);
    throw codedError(
      httpStatus.UNPROCESSABLE_ENTITY,
      `Finish your creator profile first. Missing: ${missing.join(', ')}.`,
      CREATOR_NOT_READY,
      { missing, readiness: r },
    );
  }
  return r;
}
