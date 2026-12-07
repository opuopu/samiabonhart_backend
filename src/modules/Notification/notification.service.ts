import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { READ_MARKER_TYPE } from '../Message/message.constant';

const visible = (userId: string) => ({ userId, NOT: { type: READ_MARKER_TYPE } });

export async function list(userId: string, opts: { cursor?: string; limit: number }) {
  const rows = await prisma.notification.findMany({
    where: visible(userId),
    orderBy: { createdAt: 'desc' },
    take: opts.limit + 1,
    ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
  });
  const hasMore = rows.length > opts.limit;
  const items = hasMore ? rows.slice(0, opts.limit) : rows;
  const unread = await prisma.notification.count({ where: { ...visible(userId), readAt: null } });
  return { items, nextCursor: hasMore ? items[items.length - 1].id : null, unread };
}

export async function markRead(userId: string, id: string) {
  const res = await prisma.notification.updateMany({
    where: { id, userId, readAt: null }, data: { readAt: new Date() },
  });
  if (res.count === 0) {
    const exists = await prisma.notification.findFirst({ where: { id, userId }, select: { id: true } });
    if (!exists) throw new AppError(httpStatus.NOT_FOUND, 'Notification not found');
  }
  return { id };
}

export async function markAllRead(userId: string) {
  const res = await prisma.notification.updateMany({
    where: { ...visible(userId), readAt: null }, data: { readAt: new Date() },
  });
  return { updated: res.count };
}

export async function getPrefs(userId: string) {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { notificationPrefs: true } });
  return u?.notificationPrefs ?? {};
}

export async function setPrefs(userId: string, prefs: { push?: boolean; email?: boolean; muted?: string[] }) {
  const current = (await getPrefs(userId)) as Record<string, unknown>;
  const merged = { ...current, ...prefs };
  await prisma.user.update({ where: { id: userId }, data: { notificationPrefs: merged } });
  return merged;
}
