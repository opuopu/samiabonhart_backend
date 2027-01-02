import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { checkContact, CONTACT_BLOCKED_MESSAGE } from '../../lib/contactBlocker';
import { isPlus } from '../../lib/plus';
import { UpgradeRequiredError } from '../../lib/upgrade';
import { SEEN_BY_CREATOR } from '../Booking/booking.constant';
import { prisma } from '../../lib/prisma';
import { isLive, TLiveFields } from '../CreatorProfile/creatorLive';
import { notify } from '../../lib/notify';
import { emitToRoom, threadRoom, userRoom } from '../../realtime/io';
import { screenMessageLater } from '../Moderation/moderation.ai';
import { recordViolation } from '../Strike/violation.service';
import {
  CHAT_OPEN_STATUSES, LINKABLE_BOOKING_STATUSES, MESSAGE_AHEAD_DAILY_LIMIT, PRE_TRIP_STATUSES, QUICK_REPLIES,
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
      offerTitle: true,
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

export async function isBlockedEitherWay(a: string, b: string) {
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
  return { ...page, counterpart, offerTitle: booking.offerTitle, status: booking.status };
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

/** The newest offer in a chat. A chat can hold an offer and no message at all. */
const LAST_OFFER = { orderBy: { createdAt: 'desc' }, take: 1, select: { title: true, status: true, createdAt: true } } as const;

/** Inbox (CHAT-05): booking threads and Plus conversations, newest first, with last message, last offer and unread count. */
export async function listInbox(userId: string) {
  const bookings = await prisma.booking.findMany({
    where: {
      OR: [{ clientId: userId }, { creator: { userId }, ...SEEN_BY_CREATOR }],
      // AND, because OR above is taken. A thread counts with a message or with an offer in it.
      AND: [{ OR: [{ messages: { some: {} } }, { chatOffers: { some: {} } }] }],
    },
    select: {
      id: true, status: true, clientId: true,
      offerTitle: true,
      client: { select: COUNTERPART_SELECT },
      creator: { select: { userId: true, user: { select: COUNTERPART_SELECT } } },
      messages: { orderBy: { createdAt: 'desc' }, take: 1 },
      chatOffers: LAST_OFFER,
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
        kind: 'booking' as const, bookingId: b.id, status: b.status, offerTitle: b.offerTitle,
        counterpart: toCounterpart(other), lastMessage: b.messages[0] ?? null, lastOffer: b.chatOffers[0] ?? null, unread,
      };
    }),
  );
  const conversations = await listConversations(userId);
  const at = (r: { lastMessage: { createdAt: Date } | null; lastOffer: { createdAt: Date } | null }) =>
    Math.max(r.lastMessage?.createdAt.getTime() ?? 0, r.lastOffer?.createdAt.getTime() ?? 0);
  return [...threads, ...conversations].sort((a, b) => at(b) - at(a));
}

// ---------- Plus pre-trip conversations ----------

export async function getConversation(id: string, userId: string) {
  const c = await prisma.conversation.findUnique({
    where: { id },
    select: {
      id: true, clientId: true, creatorId: true, bookingId: true,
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
    clientId: c.clientId,
    creatorId: c.creatorId,
    storedBookingId: c.bookingId ?? null,
    otherId: isClient ? c.creator.userId : c.clientId,
    counterpart: toCounterpart(isClient ? c.creator.user : c.client),
  };
}

/**
 * The booking a pre-booking conversation continues into: the stored link, or the newest live
 * booking between the same client and creator. Null while nothing is booked ("Before booking").
 */
async function linkedBookingId(clientId: string, creatorId: string, stored: string | null) {
  if (stored) return stored;
  const b = await prisma.booking.findFirst({
    where: { clientId, creatorId, status: { in: LINKABLE_BOOKING_STATUSES } },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  return b?.id ?? null;
}

export const conversationRoom = (id: string) => threadRoom(`c:${id}`);
export const canJoinConversation = async (id: string, userId: string) => { await getConversation(id, userId); };

/** A new chat needs a live creator. A chat that exists stays usable while the creator is approved (ADR-0025). */
async function canWriteTo(clientId: string, creator: { id: string } & TLiveFields): Promise<boolean> {
  if (isLive(creator)) return true;
  if (creator.status !== 'APPROVED') return false;
  return !!(await prisma.conversation.findUnique({ where: { clientId_creatorId: { clientId, creatorId: creator.id } }, select: { id: true } }));
}

/** A Plus member starts (or reopens) a chat with a creator before booking. */
export async function startConversation(clientId: string, creatorProfileId: string) {
  if (!(await isPlus(clientId))) throw new AppError(httpStatus.FORBIDDEN, 'Messaging before booking is a Makora Plus perk');
  const creator = await prisma.creatorProfile.findUnique({
    where: { id: creatorProfileId }, select: { id: true, userId: true, status: true, idStatus: true, payoutReady: true, marketOpen: true },
  });
  if (!creator || !(await canWriteTo(clientId, creator))) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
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
  const c = await getConversation(conversationId, userId);
  const bookingId = await linkedBookingId(c.clientId, c.creatorId, c.storedBookingId);
  return {
    ...(await pageMessages({ conversationId }, userId, opts)),
    counterpart: c.counterpart, bookingId, beforeBooking: bookingId === null,
  };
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
      id: true, clientId: true, creatorId: true, bookingId: true,
      client: { select: COUNTERPART_SELECT },
      creator: { select: { userId: true, user: { select: COUNTERPART_SELECT } } },
      messages: { orderBy: { createdAt: 'desc' }, take: 1 },
      chatOffers: LAST_OFFER,
    },
    orderBy: { updatedAt: 'desc' },
    take: 100,
  });
  return Promise.all(
    rows.map(async (c) => {
      const unread = await prisma.message.count({
        where: { conversationId: c.id, blocked: false, senderId: { not: userId }, readAt: null },
      });
      const bookingId = await linkedBookingId(c.clientId, c.creatorId, c.bookingId ?? null);
      return {
        kind: 'conversation' as const, conversationId: c.id, clientId: c.clientId, creatorId: c.creatorId,
        counterpart: toCounterpart(userId === c.clientId ? c.creator.user : c.client),
        lastMessage: c.messages[0] ?? null, lastOffer: c.chatOffers[0] ?? null, unread,
        // Inbox tag "Before booking" while no booking links this chat.
        bookingId, beforeBooking: bookingId === null,
      };
    }),
  );
}

/**
 * Message ahead (Makora Plus): a client writes to a creator before booking. Server-checked Plus,
 * creator must be live, block rules both ways, R8 contact blocker, and at most
 * MESSAGE_AHEAD_DAILY_LIMIT new creators per rolling 24 hours. Reuses the pair's conversation;
 * the creator replies in it through POST /messages/conversations/:id.
 */
export async function messageAhead(clientId: string, creatorProfileId: string, text: string, now: Date = new Date()) {
  if (!(await isPlus(clientId, now))) {
    throw new UpgradeRequiredError('Messaging a creator before booking is part of Makora Plus');
  }
  const creator = await prisma.creatorProfile.findUnique({
    where: { id: creatorProfileId },
    select: { id: true, userId: true, status: true, idStatus: true, payoutReady: true, marketOpen: true, user: { select: { suspendedAt: true, deletedAt: true } } },
  });
  if (!creator || creator.user?.suspendedAt || creator.user?.deletedAt || !(await canWriteTo(clientId, creator))) {
    throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
  }
  if (creator.userId === clientId) throw new AppError(httpStatus.BAD_REQUEST, 'You cannot message yourself');
  if (await isBlockedEitherWay(clientId, creator.userId)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot message this user');
  }

  const check = checkContact(text);
  if (check.blocked) {
    await recordViolation(clientId, 'CHAT', check.reasons);
    emitToRoom(userRoom(clientId), 'message:blocked', { creatorId: creator.id, reasons: check.reasons });
    return { sent: false as const, reasons: check.reasons, notice: CONTACT_BLOCKED_MESSAGE };
  }

  let conversation = await prisma.conversation.findUnique({
    where: { clientId_creatorId: { clientId, creatorId: creator.id } },
    select: { id: true },
  });
  if (!conversation) {
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const opened = await prisma.conversation.count({ where: { clientId, createdAt: { gte: since } } });
    if (opened >= MESSAGE_AHEAD_DAILY_LIMIT) {
      throw new AppError(
        httpStatus.TOO_MANY_REQUESTS,
        `You can message up to ${MESSAGE_AHEAD_DAILY_LIMIT} new creators a day. Try again tomorrow.`,
      );
    }
    conversation = await prisma.conversation.upsert({
      where: { clientId_creatorId: { clientId, creatorId: creator.id } },
      create: { clientId, creatorId: creator.id },
      update: {},
      select: { id: true },
    });
  }

  const message = await prisma.message.create({ data: { conversationId: conversation.id, senderId: clientId, body: text } });
  emitToRoom(conversationRoom(conversation.id), 'message:new', message);
  screenMessageLater(message.id);
  void notify(creator.userId, 'chat.message', { conversationId: conversation.id, messageId: message.id }, {
    title: 'New message before booking',
    body: text.length > 80 ? `${text.slice(0, 77)}...` : text,
  }).catch(() => undefined);
  return { sent: true as const, conversationId: conversation.id, message };
}
