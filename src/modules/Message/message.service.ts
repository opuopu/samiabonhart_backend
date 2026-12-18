import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { checkContact, CONTACT_BLOCKED_MESSAGE } from '../../lib/contactBlocker';
import { isPlus } from '../../lib/plus';
import { SEEN_BY_CREATOR } from '../Booking/booking.constant';
import { prisma } from '../../lib/prisma';
import { notify } from '../../lib/notify';
import { emitToRoom, threadRoom, userRoom } from '../../realtime/io';
import { screenMessageLater } from '../Moderation/moderation.ai';
import { recordViolation } from '../Strike/violation.service';
import {
  CHAT_OPEN_STATUSES, PRE_TRIP_STATUSES, QUICK_REPLIES,
} from './message.constant';

const COUNTERPART_SELECT = {
  id: true, displayName: true, handle: true, avatarUrl: true,
  creator: { select: { displayName: true } },
} as const;

type CounterpartRow = {
  id: string; displayName: string | null; handle: string; avatarUrl: string | null;
  creator: { displayName: string } | null;
};

/** Public card of the other person. Never email, phone or place. */
function toCounterpart(u: CounterpartRow) {
  return {
    userId: u.id,
    displayName: u.displayName ?? u.creator?.displayName ?? u.handle,
    handle: u.handle,
    avatarUrl: u.avatarUrl,
  };
}

/** Load the booking and make sure the user is the client or the creator. */
export async function getThread(bookingId: string, userId: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true, status: true, clientId: true,
      offer: { select: { title: true } },
      client: { select: COUNTERPART_SELECT },
      creator: { select: { userId: true, user: { select: COUNTERPART_SELECT } } },
    },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Thread not found');
  const creatorUserId = booking.creator.userId;
  if (userId !== booking.clientId && userId !== creatorUserId) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not part of this thread');
  }
  const otherId = userId === booking.clientId ? creatorUserId : booking.clientId;
  const other = userId === booking.clientId ? booking.creator.user : booking.client;
  return { booking, otherId, counterpart: toCounterpart(other) };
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
    await recordViolation(senderId, 'CHAT', check.reasons);
    emitToRoom(userRoom(senderId), 'message:blocked', { bookingId, reasons: check.reasons });
    return { sent: false as const, reasons: check.reasons, notice: CONTACT_BLOCKED_MESSAGE };
  }

  const message = await prisma.message.create({
    data: { bookingId, senderId, body: text },
  });
  emitToRoom(threadRoom(bookingId), 'message:new', message);
  screenMessageLater(message.id);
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
  const { booking, counterpart } = await getThread(bookingId, userId);
  const page = await pageMessages({ bookingId }, userId, opts);
  return { ...page, counterpart, offerTitle: booking.offer.title, status: booking.status };
}

/** Shared by booking threads and conversations. */
async function pageMessages(
  scope: { bookingId: string } | { conversationId: string }, userId: string, opts: { cursor?: string; limit: number },
) {
  const rows = await prisma.message.findMany({
    where: { ...scope, blocked: false },
    orderBy: { createdAt: 'desc' },
    take: opts.limit + 1,
    ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
  });
  const hasMore = rows.length > opts.limit;
  const items = hasMore ? rows.slice(0, opts.limit) : rows;
  // Read receipt: the latest of my messages the other side has read.
  const lastReadMine = await prisma.message.findFirst({
    where: { ...scope, senderId: userId, readAt: { not: null } },
    orderBy: { readAt: 'desc' },
    select: { readAt: true },
  });
  return {
    items,
    nextCursor: hasMore ? items[items.length - 1].id : null,
    otherReadAt: lastReadMine?.readAt ?? null,
    quickReplies: QUICK_REPLIES,
  };
}

/** Read receipts: stamp readAt on the other side's unread messages (Message.readAt). */
export async function markThreadRead(bookingId: string, userId: string) {
  await getThread(bookingId, userId);
  const now = new Date();
  await prisma.message.updateMany({
    where: { bookingId, senderId: { not: userId }, readAt: null },
    data: { readAt: now },
  });
  emitToRoom(threadRoom(bookingId), 'message:read', { bookingId, userId, readAt: now });
  return { readAt: now };
}

/** Inbox (CHAT-05): booking threads and Plus conversations, with last message and unread count. */
export async function listInbox(userId: string) {
  const bookings = await prisma.booking.findMany({
    where: {
      OR: [{ clientId: userId }, { creator: { userId }, ...SEEN_BY_CREATOR }],
      messages: { some: {} },
    },
    select: {
      id: true, status: true, clientId: true,
      offer: { select: { title: true } },
      client: { select: COUNTERPART_SELECT },
      creator: { select: { userId: true, user: { select: COUNTERPART_SELECT } } },
      messages: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
    orderBy: { updatedAt: 'desc' },
    take: 100,
  });
  const threads = await Promise.all(
    bookings.map(async (b) => {
      const unread = await prisma.message.count({
        where: { bookingId: b.id, blocked: false, senderId: { not: userId }, readAt: null },
      });
      const other = userId === b.clientId ? b.creator.user : b.client;
      return {
        kind: 'booking' as const, bookingId: b.id, status: b.status, offerTitle: b.offer.title,
        counterpart: toCounterpart(other), lastMessage: b.messages[0] ?? null, unread,
      };
    }),
  );
  const conversations = await listConversations(userId);
  return [...threads, ...conversations];
}

// ---------- Plus pre-trip conversations ----------

export async function getConversation(id: string, userId: string) {
  const c = await prisma.conversation.findUnique({
    where: { id },
    select: {
      id: true, clientId: true,
      client: { select: COUNTERPART_SELECT },
      creator: { select: { userId: true, user: { select: COUNTERPART_SELECT } } },
    },
  });
  if (!c) throw new AppError(httpStatus.NOT_FOUND, 'Conversation not found');
  if (userId !== c.clientId && userId !== c.creator.userId) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not part of this conversation');
  }
  const isClient = userId === c.clientId;
  return {
    id: c.id,
    otherId: isClient ? c.creator.userId : c.clientId,
    counterpart: toCounterpart(isClient ? c.creator.user : c.client),
  };
}

export const conversationRoom = (id: string) => threadRoom(`c:${id}`);
export const canJoinConversation = async (id: string, userId: string) => { await getConversation(id, userId); };

/** A Plus member starts (or reopens) a chat with a creator before booking. */
export async function startConversation(clientId: string, creatorProfileId: string) {
  if (!(await isPlus(clientId))) throw new AppError(httpStatus.FORBIDDEN, 'Messaging before booking is a Makora Plus perk');
  const creator = await prisma.creatorProfile.findUnique({
    where: { id: creatorProfileId }, select: { id: true, userId: true, status: true },
  });
  if (!creator || creator.status !== 'APPROVED') throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
  if (creator.userId === clientId) throw new AppError(httpStatus.BAD_REQUEST, 'You cannot message yourself');
  if (await isBlockedEitherWay(clientId, creator.userId)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot message this user');
  }
  return prisma.conversation.upsert({
    where: { clientId_creatorId: { clientId, creatorId: creator.id } },
    create: { clientId, creatorId: creator.id },
    update: {},
  });
}

export async function sendConversationMessage(conversationId: string, senderId: string, text: string) {
  const { otherId } = await getConversation(conversationId, senderId);
  if (await isBlockedEitherWay(senderId, otherId)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot message this user');
  }
  const check = checkContact(text);
  if (check.blocked) {
    await recordViolation(senderId, 'CHAT', check.reasons);
    emitToRoom(userRoom(senderId), 'message:blocked', { conversationId, reasons: check.reasons });
    return { sent: false as const, reasons: check.reasons, notice: CONTACT_BLOCKED_MESSAGE };
  }
  const message = await prisma.message.create({ data: { conversationId, senderId, body: text } });
  emitToRoom(conversationRoom(conversationId), 'message:new', message);
  screenMessageLater(message.id);
  void notify(otherId, 'chat.message', { conversationId, messageId: message.id }, {
    title: 'New message',
    body: text.length > 80 ? `${text.slice(0, 77)}...` : text,
  }).catch(() => undefined);
  return { sent: true as const, message };
}

export async function listConversationMessages(
  conversationId: string, userId: string, opts: { cursor?: string; limit: number },
) {
  const { counterpart } = await getConversation(conversationId, userId);
  return { ...(await pageMessages({ conversationId }, userId, opts)), counterpart };
}

export async function markConversationRead(conversationId: string, userId: string) {
  await getConversation(conversationId, userId);
  const now = new Date();
  await prisma.message.updateMany({
    where: { conversationId, senderId: { not: userId }, readAt: null },
    data: { readAt: now },
  });
  emitToRoom(conversationRoom(conversationId), 'message:read', { conversationId, userId, readAt: now });
  return { readAt: now };
}

export async function listConversations(userId: string) {
  const rows = await prisma.conversation.findMany({
    where: { OR: [{ clientId: userId }, { creator: { userId } }] },
    select: {
      id: true, clientId: true, creatorId: true,
      client: { select: COUNTERPART_SELECT },
      creator: { select: { userId: true, user: { select: COUNTERPART_SELECT } } },
      messages: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
    orderBy: { updatedAt: 'desc' },
    take: 100,
  });
  return Promise.all(
    rows.map(async (c) => {
      const unread = await prisma.message.count({
        where: { conversationId: c.id, blocked: false, senderId: { not: userId }, readAt: null },
      });
      return {
        kind: 'conversation' as const, conversationId: c.id, clientId: c.clientId, creatorId: c.creatorId,
        counterpart: toCounterpart(userId === c.clientId ? c.creator.user : c.client),
        lastMessage: c.messages[0] ?? null, unread,
      };
    }),
  );
}
