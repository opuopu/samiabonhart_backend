import { prisma } from '../../lib/prisma';

/** "Finish setup to get booked" checklist (VER-04): profile, ID, payout. */
const getChecklist = async (userId: string) => {
  const [user, profile] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { idStatus: true, blueCheck: true } }),
    prisma.creatorProfile.findUnique({
      where: { userId },
      select: { displayName: true, skills: true, city: true, payoutReady: true },
    }),
  ]);

  const profileDone = Boolean(
    profile && profile.displayName.trim() && profile.skills.length > 0 && profile.city,
  );
  const idDone = user?.idStatus === 'VERIFIED' && user.blueCheck === true;
  const payoutDone = profile?.payoutReady === true;

  return {
    items: [
      { key: 'profile', done: profileDone },
      { key: 'id', done: idDone, idStatus: user?.idStatus ?? 'NONE' },
      { key: 'payout', done: payoutDone },
    ],
    done: profileDone && idDone && payoutDone,
  };
};

export const CreatorSetupService = { getChecklist };
