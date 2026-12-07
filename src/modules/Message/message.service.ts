import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { checkContact, CONTACT_BLOCKED_MESSAGE } from '../../lib/contactBlocker';
import { isPlus } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { notify } from '../../lib/notify';
import { emitToRoom, threadRoom, userRoom } from '../../realtime/io';
import {
  CHAT_OPEN_STATUSES, PRE_TRIP_STATUSES, QUICK_REPLIES, READ_MARKER_TYPE,
} from './message.constant';

/** Load the booking and make sure the user is the client or the creator. */
export async function getThread(bookingId: string, userId: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, status: true, clientId: true, creator: { select: { userId: true } } },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Thread not found');
  const creatorUserId = booking.creator.userId;
  if (userId !== booking.clientId && userId !== creatorUserId) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not part of this thread');
  }
  const otherId = userId === booking.clientId ? creatorUserId : booking.clientId;
  return { booking, otherId };
}

async function isBlockedEitherWay(a: string, b: string) {
  const row = await prisma.block.findFirst({
    where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] },
    select: { blockerId: true },
  });
  return row !== null;
}

export async function sendMessage(bookingId: string, senderId: string, text: string) {
  const { booking, otherId } = await getThread(bookingId, senderId);

  if (await isBlockedEitherWay(senderId, otherId)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot message this user');
  }

  if (PRE_TRIP_STATUSES.includes(booking.status)) {
    if (!(await isPlus(senderId))) {
      throw new AppError(httpStatus.FORBIDDEN, 'Chat opens when the booking is accepted');
    }
  } else if (!CHAT_OPEN_STATUSES.includes(booking.status)) {
    throw new AppError(httpStatus.FORBIDDEN, 'This chat is closed');
  }

  const check = checkContact(text);
  if (check.blocked) {
    // Not stored, not delivered. Count the attempt (R8).
    await prisma.user.update({ where: { id: senderId }, data: { violationCount: { increment: 1 } } });
    emitToRoom(userRoom(senderId), 'message:blocked', { bookingId, reasons: check.reasons });
    return { sent: false as const, reasons: check.reasons, notice: CONTACT_BLOCKED_MESSAGE };
  }

  const message = await prisma.message.create({
    data: { bookingId, senderId, body: text },
  });
  emitToRoom(threadRoom(bookingId), 'message:new', message);
  void notify(otherId, 'chat.message', { bookingId, messageId: message.id }, {
    title: 'New message',
    body: text.length > 80 ? `${text.slice(0, 77)}...` : text,
  }).catch(() => undefined);
  return { sent: true as const, message };
}

/** System message (on the way, check-in, cancellation). Bypasses the blocker. */
export async function postSystemMessage(bookingId: string, body: string) {
  const message = await prisma.message.create({ data: { bookingId, body, system: true } });
  emitToRoom(threadRoom(bookingId), 'message:new', message);
  return message;
}

export async function listMessages(
  bookingId: string, userId: string, opts: { cursor?: string; limit: number },
) {
  await getThread(bookingId, userId);
  const rows = await prisma.message.findMany({
    where: { bookingId, blocked: false },
    orderBy: { createdAt: 'desc' },
    take: opts.limit + 1,
    ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
  });
  const hasMore = rows.length > opts.limit;
  const items = hasMore ? rows.slice(0, opts.limit) : rows;
  const other = await prisma.notification.findFirst({
    where: { type: READ_MARKER_TYPE, payload: { path: ['bookingId'], equals: bookingId }, NOT: { userId } },
    select: { readAt: true },
  });
  return {
    items,
    nextCursor: hasMore ? items[items.length - 1].id : null,
    otherReadAt: other?.readAt ?? null,
    quickReplies: QUICK_REPLIES,
  };
}

/**
 * Read receipts. The Message table has no read column, so the last-read time is kept
 * as one marker row per user and thread in Notification (type chat.read), hidden from the list.
 */
export async function markThreadRead(bookingId: string, userId: string) {
  await getThread(bookingId, userId);
  const now = new Date();
  const existing = await prisma.notification.findFirst({
    where: { userId, type: READ_MARKER_TYPE, payload: { path: ['bookingId'], equals: bookingId } },
    select: { id: true },
  });
  if (existing) {
    await prisma.notification.update({ where: { id: existing.id }, data: { readAt: now } });
  } else {
    await prisma.notification.create({
      data: { userId, type: READ_MARKER_TYPE, payload: { bookingId }, readAt: now },
    });
  }
  emitToRoom(threadRoom(bookingId), 'message:read', { bookingId, userId, readAt: now });
  return { readAt: now };
}

/** Inbox (CHAT-05): bookings where chat exists, with last message and unread count. */
export async function listInbox(userId: string) {
  const bookings = await prisma.booking.findMany({
    where: {
      OR: [{ clientId: userId }, { creator: { userId } }],
      messages: { some: {} },
    },
    select: {
      id: true, status: true, clientId: true,
      messages: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
    orderBy: { updatedAt: 'desc' },
    take: 100,
  });
  const markers = await prisma.notification.findMany({
    where: { userId, type: READ_MARKER_TYPE },
    select: { payload: true, readAt: true },
  });
  const lastRead = new Map<string, Date | null>();
  for (const m of markers) lastRead.set((m.payload as { bookingId: string }).bookingId, m.readAt);
  return Promise.all(
    bookings.map(async (b) => {
      const since = lastRead.get(b.id);
      const unread = await prisma.message.count({
        where: {
          bookingId: b.id, blocked: false, senderId: { not: userId },
          ...(since ? { createdAt: { gt: since } } : {}),
        },
      });
      return { bookingId: b.id, status: b.status, lastMessage: b.messages[0] ?? null, unread };
    }),
  );
}
