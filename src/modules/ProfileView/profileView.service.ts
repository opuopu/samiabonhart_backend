import { isPlus } from '../../lib/plus';
import { prisma } from '../../lib/prisma';

/** Records a view unless it is a self view or the viewer is Plus with private browsing on. */
async function record(viewerId: string, viewedId: string): Promise<boolean> {
  if (viewerId === viewedId) return false;
  const viewer = await prisma.user.findUnique({
    where: { id: viewerId },
    select: { privateBrowsing: true },
  });
  if (viewer?.privateBrowsing && (await isPlus(viewerId))) return false;
  await prisma.profileView.create({ data: { viewerId, viewedId } });
  return true;
}

/** Free: count only. Plus: count and the list of viewers. */
async function whoViewed(userId: string) {
  const [plus, count] = await Promise.all([
    isPlus(userId),
    prisma.profileView.count({ where: { viewedId: userId } }),
  ]);
  if (!plus) return { count, viewers: null, locked: true };

  const rows = await prisma.profileView.findMany({
    where: { viewedId: userId },
    orderBy: { at: 'desc' },
    take: 100,
    select: {
      at: true,
      viewer: { select: { id: true, displayName: true, handle: true, avatarUrl: true } },
    },
  });
  return {
    count,
    locked: false,
    viewers: rows.map((r) => ({ ...r.viewer, at: r.at })),
  };
}

export const ProfileViewService = { record, whoViewed };
