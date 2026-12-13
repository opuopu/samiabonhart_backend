import { prisma } from '../../lib/prisma';
import { portfolioMin, readinessOf } from './creatorSetup.readiness';

/**
 * "Finish setup to get booked" checklist (VER-04, ADR-0014):
 * profile, photo, bio, portfolio, ID, payout.
 */
const getChecklist = async (userId: string) => {
  const [user, profile, min] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { idStatus: true, blueCheck: true, avatarUrl: true } }),
    prisma.creatorProfile.findUnique({
      where: { userId },
      select: { displayName: true, skills: true, city: true, bio: true, payoutReady: true, _count: { select: { portfolio: true } } },
    }),
    portfolioMin(),
  ]);

  const profileDone = Boolean(
    profile && profile.displayName.trim() && profile.skills.length > 0 && profile.city,
  );
  const r = readinessOf(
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

  return {
    items: [
      { key: 'profile', done: profileDone },
      { key: 'photo', done: r.photo },
      { key: 'bio', done: r.bio },
      { key: 'portfolio', done: r.portfolioCount >= r.portfolioMin, count: r.portfolioCount, min: r.portfolioMin },
      { key: 'id', done: r.id, idStatus: user?.idStatus ?? 'NONE' },
      { key: 'payout', done: r.payout },
    ],
    done: profileDone && r.ready,
  };
};

export const CreatorSetupService = { getChecklist };
