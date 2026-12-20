import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { activeGenreCountForUser } from '../Genre/genre.links';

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

/** Search works on the saved point: a creator without one never shows up. */
export async function hasPosition(userId: string): Promise<boolean> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { lat: true, lng: true } });
  return u?.lat != null && u?.lng != null;
}

/**
 * 422 CREATOR_NOT_READY with the missing keys, unless the creator is ready.
 * needPosition (submit only) also asks for a saved place: 'location'.
 * needGenres (submit only) asks for at least one active genre (ADR-0022). Approval by an admin
 * does not ask for it, so a profile that was sent before genres existed can still be approved.
 */
export async function assertCreatorReady(userId: string, opts: { needPosition?: boolean; needGenres?: boolean } = {}): Promise<Readiness> {
  const r = await loadReadiness(userId);
  const missing = missingKeys(r);
  if (opts.needGenres && (await activeGenreCountForUser(userId)) === 0) {
    // Checklist order: genres come after bio.
    const at = missing.findIndex((k) => k === 'portfolio' || k === 'id' || k === 'payout');
    missing.splice(at < 0 ? missing.length : at, 0, 'genres');
  }
  if (opts.needPosition && !(await hasPosition(userId))) missing.push('location');
  if (missing.length > 0) {
    throw codedError(
      httpStatus.UNPROCESSABLE_ENTITY,
      `Finish your creator profile first. Missing: ${missing.join(', ')}.`,
      CREATOR_NOT_READY,
      { missing, readiness: r },
    );
  }
  return r;
}
