import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { activeGenreCountForUser } from '../Genre/genre.links';

export const CREATOR_NOT_READY = 'CREATOR_NOT_READY';

/** Where a creator stands. `ready` = enough for review and approval; ID and payouts are only needed to go live (ADR-0025). */
export type Readiness = {
  photo: boolean;
  /** Shown to admins only: a bio is optional. */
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
  return { ...r, ready: r.photo && r.portfolioCount >= portfolioMin };
}

/** Keys still missing for review and approval, in checklist order. */
export function missingKeys(r: Readiness): string[] {
  const out: string[] = [];
  if (!r.photo) out.push('photo');
  if (r.portfolioCount < r.portfolioMin) out.push('portfolio');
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

/** Name, city and saved point. Search works on the point: a creator without one never shows up. */
async function missingBasics(userId: string): Promise<string[]> {
  const [u, cp] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { lat: true, lng: true, homeCity: true } }),
    prisma.creatorProfile.findUnique({ where: { userId }, select: { displayName: true, city: true } }),
  ]);
  const placed = u?.lat != null && u?.lng != null && !!(cp?.city?.trim() || u.homeCity?.trim());
  return [...(cp?.displayName?.trim() ? [] : ['name']), ...(placed ? [] : ['location'])];
}

type TNeeds = { needPosition?: boolean; needGenres?: boolean };

/** Everything the submit asks for. */
export const SUBMIT_NEEDS: TNeeds = { needPosition: true, needGenres: true };

export async function missingFor(userId: string, opts: TNeeds = {}): Promise<{ readiness: Readiness; missing: string[] }> {
  const readiness = await loadReadiness(userId);
  const missing = missingKeys(readiness);
  if (opts.needGenres && (await activeGenreCountForUser(userId)) === 0) {
    // Checklist order: genres come after the photo.
    const at = missing.indexOf('portfolio');
    missing.splice(at < 0 ? missing.length : at, 0, 'genres');
  }
  if (opts.needPosition) missing.push(...(await missingBasics(userId)));
  return { readiness, missing };
}

/**
 * 422 CREATOR_NOT_READY with the missing keys, unless the creator is ready.
 * needPosition (submit only) also asks for a name ('name') and a city with its point ('location').
 * needGenres (submit only) asks for at least one active genre (ADR-0022). Approval by an admin
 * does not ask for it, so a profile that was sent before genres existed can still be approved.
 */
export async function assertCreatorReady(userId: string, opts: TNeeds = {}): Promise<Readiness> {
  const { readiness, missing } = await missingFor(userId, opts);
  if (missing.length > 0) {
    throw codedError(
      httpStatus.UNPROCESSABLE_ENTITY,
      `Finish your creator profile first. Missing: ${missing.join(', ')}.`,
      CREATOR_NOT_READY,
      { missing, readiness },
    );
  }
  return readiness;
}
