import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { emitToRoom, userRoom } from '../../realtime/io';

// Reading a chat also reads its notices, so the bell does not count what the person has already seen.

type TChat = { bookingId: string } | { conversationId: string };

const tellCount = async (userId: string, chat: TChat) => {
  const unread = await prisma.notification.count({ where: { userId, readAt: null } });
  emitToRoom(userRoom(userId), 'notification:read', { ...chat, unread });
};

/** Never fails the reading of the chat. */
export async function readChatNotices(userId: string, chat: TChat, now = new Date()): Promise<void> {
  const [path, id] = 'bookingId' in chat ? ['bookingId', chat.bookingId] : ['conversationId', chat.conversationId];
  try {
    const { count } = await prisma.notification.updateMany({
      where: { userId, type: 'chat.message', readAt: null, payload: { path: [path], equals: id } },
      data: { readAt: now },
    });
    if (count > 0) await tellCount(userId, chat);
  } catch (err) {
    logger.warn({ err, userId }, 'chat notices not marked read');
  }
}

/** The chat was open: the message was read before its notice was saved. */
export async function readLateNotice(userId: string, chat: TChat, noticeId: string, messageId: string): Promise<void> {
  const message = await prisma.message.findUnique({ where: { id: messageId }, select: { readAt: true } });
  if (!message?.readAt) return;
  const { count } = await prisma.notification.updateMany({ where: { id: noticeId, userId, readAt: null }, data: { readAt: message.readAt } });
  if (count > 0) await tellCount(userId, chat);
}
