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

/** Free: count only. Plus: one row per person, as @handle, last time and number of views (no name, no photo). */
async function whoViewed(userId: string) {
  const [plus, count] = await Promise.all([
    isPlus(userId),
    prisma.profileView.count({ where: { viewedId: userId } }),
  ]);
  if (!plus) return { count, viewers: null, locked: true };

  const rows = await prisma.profileView.groupBy({
    by: ['viewerId'],
    where: { viewedId: userId },
    _max: { at: true },
    _count: { _all: true },
    orderBy: { _max: { at: 'desc' } },
    take: 100,
  });
  const people = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.viewerId) } }, select: { id: true, handle: true } });
  const handles = new Map(people.map((p) => [p.id, p.handle]));
  return {
    count,
    locked: false,
    viewers: rows.map((r) => ({ id: r.viewerId, handle: handles.get(r.viewerId) ?? '', at: r._max.at, views: r._count._all })),
  };
}

export const ProfileViewService = { record, whoViewed };
