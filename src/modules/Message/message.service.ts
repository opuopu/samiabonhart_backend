import httpStatus from 'http-status';
import type { Attachment, BookingStatus, Message } from '../../../generated/prisma/client';
import AppError, { codedError } from '../../errors/AppError';
import { checkContact, CONTACT_BLOCKED_MESSAGE } from '../../lib/contactBlocker';
import { isPlus } from '../../lib/plus';
import { ruleBool } from '../../lib/ruleNumber';
import { UpgradeRequiredError } from '../../lib/upgrade';
import { blockedAnswer } from '../Block/block.answer';
import { isBlockedEitherWay } from '../Block/block.hides';
import { SEEN_BY_CREATOR } from '../Booking/booking.constant';
import { prisma } from '../../lib/prisma';
import { isLive, TLiveFields } from '../CreatorProfile/creatorLive';
import { notify } from '../../lib/notify';
import { emitToRoom, threadRoom, userRoom } from '../../realtime/io';
import { checkFileName } from '../Attachment/attachment.name';
import { filesLine, WITH_FILES, withFiles } from '../Attachment/attachment.out';
import { canSendPdf } from '../Attachment/attachment.pdfOn';
import { saveWithFiles } from '../Attachment/attachment.service';
import type { TSentFile } from '../Attachment/attachment.validation';
import { screenMessageLater } from '../Moderation/moderation.ai';
import { readChatNotices, readLateNotice } from '../Notification/notification.chat';
import { recordViolation } from '../Strike/violation.service';
import {
  CHAT_OPEN_STATUSES, LINKABLE_BOOKING_STATUSES, MESSAGE_AHEAD_DAILY_LIMIT, PRE_TRIP_STATUSES,
} from './message.constant';
import { quickRepliesFor } from './message.quickReplies';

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
      offerTitle: true, format: true, deliveryDueAt: true,
      client: { select: COUNTERPART_SELECT },
      creator: { select: { userId: true, user: { select: COUNTERPART_SELECT } } },
    },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Thread not found');
  const creatorUserId = booking.creator.userId;
  if (userId !== booking.clientId && userId !== creatorUserId) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not part of this thread');
  }
  const isClient = userId === booking.clientId;
  const [me, other] = isClient ? [booking.client, booking.creator.user] : [booking.creator.user, booking.client];
  return { booking, isClient, otherId: isClient ? creatorUserId : booking.clientId, counterpart: toCounterpart(other), myName: toCounterpart(me).displayName };
}

export { isBlockedEitherWay };

type TScope = { bookingId: string } | { conversationId: string };
const roomOf = (scope: TScope) => ('bookingId' in scope ? threadRoom(scope.bookingId) : conversationRoom(scope.conversationId));

const attachmentsOn = () => ruleBool('CHAT_ATTACHMENTS_ENABLED');

/** Photos and files go only through a chat with an accepted booking. */
async function assertCanAttach(files: TSentFile[], isOpen: () => boolean | Promise<boolean>) {
  if (!files.length) return;
  if (!(await attachmentsOn())) throw codedError(httpStatus.FORBIDDEN, 'Photos and files cannot be sent right now.', 'CHAT_ATTACH_OFF');
  if (!(await isOpen())) throw codedError(httpStatus.FORBIDDEN, 'You can send photos and files once a booking is accepted.', 'CHAT_ATTACH_LATER');
}

/** The contact blocker (R8) over the text and the file names. */
function checkAll(text: string, files: TSentFile[]) {
  const names = files.map((f) => checkFileName(f.name ?? ''));
  const reasons = [...new Set([...checkContact(text).reasons, ...names.flatMap((n) => n.reasons)])];
  return { blocked: reasons.length > 0, reasons, files: files.map((f, i) => ({ key: f.key, name: names[i].name })) };
}

/** Saves a checked message, shows it in the open chat and tells the other person who wrote. */
async function postMessage(scope: TScope, senderId: string, senderName: string, otherId: string, text: string, files: TSentFile[]) {
  const message = await saveWithFiles(senderId, 'chat', files, async (rows) => {
    const data = { ...scope, senderId, body: text };
    const saved: Message & { attachments?: Attachment[] } = rows.length
      ? await prisma.message.create({ data: { ...data, attachments: { create: rows } }, include: WITH_FILES })
      : await prisma.message.create({ data });
    return saved;
  });
  const out = await withFiles(message);
  emitToRoom(roomOf(scope), 'message:new', out);
  screenMessageLater(message.id);
  const line = text || filesLine(out.attachments);
  void notify(otherId, 'chat.message', { ...scope, messageId: message.id, senderId }, {
    title: senderName,
    body: line.length > 80 ? `${line.slice(0, 77)}...` : line,
  }).then((notice) => notice && readLateNotice(otherId, scope, notice.id, message.id)).catch(() => undefined);
  return out;
}

export async function sendMessage(bookingId: string, senderId: string, text: string, attachments: TSentFile[] = []) {
  const { booking, otherId, myName } = await getThread(bookingId, senderId);

  if (await isBlockedEitherWay(senderId, otherId)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot message this user');
  }

  await assertCanAttach(attachments, () => !PRE_TRIP_STATUSES.includes(booking.status));
  if (PRE_TRIP_STATUSES.includes(booking.status)) {
    if (!(await isPlus(senderId))) {
      throw new AppError(httpStatus.FORBIDDEN, 'Chat opens when the booking is accepted');
    }
  } else if (!CHAT_OPEN_STATUSES.includes(booking.status)) {
    throw new AppError(httpStatus.FORBIDDEN, 'This chat is closed');
  }

  const check = checkAll(text, attachments);
  if (check.blocked) {
    // Not stored, not delivered. Count the attempt (R8).
    await recordViolation(senderId, 'CHAT', check.reasons);
    emitToRoom(userRoom(senderId), 'message:blocked', { bookingId, reasons: check.reasons });
    return { sent: false as const, reasons: check.reasons, notice: CONTACT_BLOCKED_MESSAGE };
  }

  return { sent: true as const, message: await postMessage({ bookingId }, senderId, myName, otherId, text, check.files) };
}

/** System message (on the way, check-in, cancellation). Bypasses the blocker. */
export async function postSystemMessage(bookingId: string, body: string) {
  const message = await withFiles(await prisma.message.create({ data: { bookingId, body, system: true } }));
  emitToRoom(threadRoom(bookingId), 'message:new', message);
  return message;
}

export async function listMessages(
  bookingId: string, userId: string, opts: { cursor?: string; limit: number },
) {
  const { booking, isClient, otherId, counterpart } = await getThread(bookingId, userId);
  const page = await pageMessages({ bookingId }, userId, opts);
  const canAttach = CHAT_OPEN_STATUSES.includes(booking.status) && (await attachmentsOn()) && !(await isBlockedEitherWay(userId, otherId));
  return { ...page, quickReplies: quickRepliesFor(booking, isClient), counterpart, offerTitle: booking.offerTitle, status: booking.status, canAttach, canAttachPdf: canAttach && canSendPdf() };
}

/** Shared by booking threads and conversations. */
async function pageMessages(
  scope: TScope, userId: string, opts: { cursor?: string; limit: number },
) {
  const rows = await prisma.message.findMany({
    where: { ...scope, blocked: false },
    include: WITH_FILES,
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
    items: await Promise.all(items.map(withFiles)),
    nextCursor: hasMore ? items[items.length - 1].id : null,
    otherReadAt: lastReadMine?.readAt ?? null,
    // Booking chats fill these in by the state of the booking.
    quickReplies: [] as string[],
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
  await readChatNotices(userId, { bookingId }, now);
  emitToRoom(threadRoom(bookingId), 'message:read', { bookingId, userId, readAt: now });
  return { readAt: now };
}

/** The newest offer in a chat. A chat can hold an offer and no message at all. */
const LAST_OFFER = { orderBy: { createdAt: 'desc' }, take: 1, select: { title: true, status: true, createdAt: true } } as const;

/** The newest message for an inbox line. A message with only files gets a line of its own, like "3 photos". */
async function lastLine(m?: Message & { attachments?: Attachment[] }) {
  if (!m) return null;
  const out = await withFiles(m);
  return { ...out, body: m.body || filesLine(out.attachments) };
}

/** Inbox (CHAT-05): booking threads and Plus conversations, newest first, with last message, last offer and unread count. */
export async function listInbox(userId: string) {
  const bookings = await prisma.booking.findMany({
    where: {
      OR: [{ clientId: userId }, { creator: { userId }, ...SEEN_BY_CREATOR }],
      // AND, because OR above is taken. A thread counts with a message or with an offer in it.
      AND: [{ OR: [{ messages: { some: {} } }, { chatOffers: { some: {} } }] }],
    },
    select: {
      id: true, status: true, clientId: true, cancelTier: true,
      offerTitle: true,
      client: { select: COUNTERPART_SELECT },
      creator: { select: { userId: true, user: { select: COUNTERPART_SELECT } } },
      messages: { orderBy: { createdAt: 'desc' }, take: 1, include: WITH_FILES },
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
        /** The client did not come: saved as a cancel by the client, but nobody cancelled. */
        clientNoShow: b.status === 'CANCELLED_BY_CLIENT' && b.cancelTier === 'NO_SHOW',
        counterpart: toCounterpart(other), lastMessage: await lastLine(b.messages[0]), lastOffer: b.chatOffers[0] ?? null, unread,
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
    myName: toCounterpart(isClient ? c.client : c.creator.user).displayName,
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

/** Photos and files wait for an accepted booking between the two, also in a chat that began before it. */
const hasOpenBooking = async (clientId: string, creatorId: string) =>
  (await prisma.booking.count({ where: { clientId, creatorId, status: { in: CHAT_OPEN_STATUSES as BookingStatus[] } } })) > 0;

/** For "is typing": the person could send a message in this chat now. Throws when they are not part of it. */
export async function canWriteNow(kind: 'booking' | 'conversation', id: string, userId: string): Promise<boolean> {
  if (kind === 'conversation') return !(await isBlockedEitherWay(userId, (await getConversation(id, userId)).otherId));
  const { booking, otherId } = await getThread(id, userId);
  if (await isBlockedEitherWay(userId, otherId)) return false;
  return CHAT_OPEN_STATUSES.includes(booking.status) || (PRE_TRIP_STATUSES.includes(booking.status) && (await isPlus(userId)));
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
  if (await isBlockedEitherWay(clientId, creator.userId)) throw await blockedAnswer(clientId, creator.userId, 'Creator not found');
  return prisma.conversation.upsert({
    where: { clientId_creatorId: { clientId, creatorId: creator.id } },
    create: { clientId, creatorId: creator.id },
    update: {},
  });
}

export async function sendConversationMessage(conversationId: string, senderId: string, text: string, attachments: TSentFile[] = []) {
  const { otherId, clientId, creatorId, myName } = await getConversation(conversationId, senderId);
  if (await isBlockedEitherWay(senderId, otherId)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot message this user');
  }
  await assertCanAttach(attachments, () => hasOpenBooking(clientId, creatorId));
  const check = checkAll(text, attachments);
  if (check.blocked) {
    await recordViolation(senderId, 'CHAT', check.reasons);
    emitToRoom(userRoom(senderId), 'message:blocked', { conversationId, reasons: check.reasons });
    return { sent: false as const, reasons: check.reasons, notice: CONTACT_BLOCKED_MESSAGE };
  }
  return { sent: true as const, message: await postMessage({ conversationId }, senderId, myName, otherId, text, check.files) };
}

export async function listConversationMessages(
  conversationId: string, userId: string, opts: { cursor?: string; limit: number },
) {
  const c = await getConversation(conversationId, userId);
  const bookingId = await linkedBookingId(c.clientId, c.creatorId, c.storedBookingId);
  const canAttach = bookingId !== null && (await attachmentsOn()) && (await hasOpenBooking(c.clientId, c.creatorId)) && !(await isBlockedEitherWay(userId, c.otherId));
  return {
    ...(await pageMessages({ conversationId }, userId, opts)),
    counterpart: c.counterpart, bookingId, beforeBooking: bookingId === null, canAttach, canAttachPdf: canAttach && canSendPdf(),
  };
}

export async function markConversationRead(conversationId: string, userId: string) {
  await getConversation(conversationId, userId);
  const now = new Date();
  await prisma.message.updateMany({
    where: { conversationId, senderId: { not: userId }, readAt: null },
    data: { readAt: now },
  });
  await readChatNotices(userId, { conversationId }, now);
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
      messages: { orderBy: { createdAt: 'desc' }, take: 1, include: WITH_FILES },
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
        lastMessage: await lastLine(c.messages[0]), lastOffer: c.chatOffers[0] ?? null, unread,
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
  if (await isBlockedEitherWay(clientId, creator.userId)) throw await blockedAnswer(clientId, creator.userId, 'Creator not found');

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

  const me = await prisma.user.findUnique({ where: { id: clientId }, select: COUNTERPART_SELECT });
  const message = await postMessage({ conversationId: conversation.id }, clientId, me ? toCounterpart(me).displayName : 'New message', creator.userId, text, []);
  return { sent: true as const, conversationId: conversation.id, message };
}
