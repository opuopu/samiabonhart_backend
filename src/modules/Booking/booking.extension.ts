import { randomUUID } from 'crypto';
import httpStatus from 'http-status';
import { z } from 'zod';
import AppError, { codedError } from '../../errors/AppError';
import { checkContact, contactBlocked } from '../../lib/contactBlocker';
import { dayNote, dayText } from '../../lib/dateText';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { currentUserId } from './booking.controller';
import { awaitsDelivery, deliveryInfo, isOverdue } from './booking.delivery';
import { rule } from './booking.rules';
import { refundUndelivered } from './booking.service';
import { SYSTEM_TEXT, systemNote } from './booking.system';

// Delivery due date (owner decision 2026-12-26). Before the date the creator may ask for more time and the
// client answers. After the date, with nothing delivered, the client gives more time or takes a full refund.
// Every change is one guarded update of the booking row, so two actions at the same moment cannot both win.

const DAY = 86_400_000;
const CHANGED = 'Booking changed, reload and try again';

async function loadParty(bookingId: string, userId: string, side: 'client' | 'creator') {
  const b = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!b) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  const creator = await prisma.creatorProfile.findUnique({ where: { id: b.creatorId } });
  if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  const ownerId = side === 'client' ? b.clientId : creator.userId;
  if (ownerId !== userId) throw new AppError(httpStatus.FORBIDDEN, side === 'client' ? 'Only the client of this booking can do this' : 'Only the creator of this booking can do this');
  return { b, clientId: b.clientId, creatorUserId: creator.userId };
}

/** Day in notifications (the payload lets the app show the phone's own day) and in chat rows. */
const day = dayText;

async function current(bookingId: string) {
  const b = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!b) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  return deliveryInfo(b);
}

/**
 * Creator asks for more time: only before the due date, a later date at most DELIVERY_EXTENSION_MAX_DAYS after
 * the current one, DELIVERY_EXTENSION_MAX times per booking and one open request at a time.
 */
export async function requestExtension(creatorUserId: string, bookingId: string, input: TExtensionInput, now = new Date()) {
  const reason = input.reason.trim();
  if (checkContact(reason).blocked) throw new AppError(httpStatus.BAD_REQUEST, contactBlocked('in the reason'));
  const { b, clientId } = await loadParty(bookingId, creatorUserId, 'creator');
  const due = b.deliveryDueAt;
  if (!awaitsDelivery(b) || !due) throw new AppError(httpStatus.CONFLICT, 'You can ask for more time only while a delivery is due');
  if (isOverdue(b, now)) throw codedError(httpStatus.CONFLICT, 'The due date has passed. Deliver now, or the client can give you more time.', 'DELIVERY_OVERDUE');
  if (b.pendingExtensionId) throw codedError(httpStatus.CONFLICT, 'Your client has not answered your last request yet', 'EXTENSION_PENDING');
  const [max, maxDays] = await Promise.all([rule('DELIVERY_EXTENSION_MAX'), rule('DELIVERY_EXTENSION_MAX_DAYS')]);
  const used = b.extensionRequests ?? 0;
  if (used >= max) throw codedError(httpStatus.CONFLICT, `You have used all ${max} requests for more time on this booking`, 'EXTENSIONS_USED');
  const newDueAt = new Date(input.newDueAt);
  if (newDueAt.getTime() <= due.getTime()) throw new AppError(httpStatus.BAD_REQUEST, 'Choose a date after the current due date');
  if (newDueAt.getTime() > due.getTime() + maxDays * DAY) throw new AppError(httpStatus.BAD_REQUEST, `You can ask for up to ${maxDays} more days`);

  const id = randomUUID();
  await prisma.$transaction(async (tx) => {
    const res = await tx.booking.updateMany({
      where: { id: bookingId, status: b.status, deliveryDueAt: due, extensionRequests: used, pendingExtensionId: null },
      data: { extensionRequests: used + 1, pendingExtensionId: id },
    });
    if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, CHANGED);
    await tx.deliveryExtension.create({
      data: { id, bookingId, by: 'CREATOR', requestedById: creatorUserId, previousDueAt: due, newDueAt, reason, status: 'PENDING', createdAt: now },
    });
  });
  tell(clientId, 'booking.extension_requested', { bookingId, extensionId: id, newDueAt: newDueAt.toISOString(), ...dayNote(newDueAt, day(newDueAt)) }, 'Your creator asked for more time',
    `They would like to deliver by ${day(newDueAt)}. Accept or decline in the booking.`);
  await systemNote(bookingId, SYSTEM_TEXT.extensionRequested(day(newDueAt)));
  return current(bookingId);
}

/** Client answers the open request: accept moves the due date, decline keeps it. */
export async function answerExtension(clientId: string, bookingId: string, extensionId: string, accept: boolean, now = new Date()) {
  const { b, creatorUserId } = await loadParty(bookingId, clientId, 'client');
  const ext = await prisma.deliveryExtension.findUnique({ where: { id: extensionId } });
  if (!ext || ext.bookingId !== bookingId) throw new AppError(httpStatus.NOT_FOUND, 'Request not found');
  if (ext.status !== 'PENDING' || b.pendingExtensionId !== extensionId || !awaitsDelivery(b)) {
    throw codedError(httpStatus.CONFLICT, 'This request is no longer open', 'EXTENSION_CLOSED');
  }
  if (accept && ext.newDueAt.getTime() <= now.getTime()) {
    throw codedError(httpStatus.CONFLICT, 'That date has already passed. You can give more time or get a full refund.', 'EXTENSION_EXPIRED');
  }
  await prisma.$transaction(async (tx) => {
    const res = await tx.booking.updateMany({
      where: { id: bookingId, status: b.status, pendingExtensionId: extensionId },
      data: { pendingExtensionId: null, ...(accept ? { deliveryDueAt: ext.newDueAt } : {}) },
    });
    if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, CHANGED);
    await tx.deliveryExtension.update({ where: { id: extensionId }, data: { status: accept ? 'ACCEPTED' : 'DECLINED', answeredAt: now } });
  });
  const p = { bookingId, extensionId, newDueAt: ext.newDueAt.toISOString() };
  if (accept) {
    tell(creatorUserId, 'booking.extension_accepted', { ...p, ...dayNote(ext.newDueAt, day(ext.newDueAt)) }, 'More time accepted', `Your client accepted. Deliver by ${day(ext.newDueAt)}.`);
    await systemNote(bookingId, SYSTEM_TEXT.extensionAccepted(day(ext.newDueAt)));
  } else {
    tell(creatorUserId, 'booking.extension_declined', { ...p, ...(b.deliveryDueAt ? dayNote(b.deliveryDueAt, day(b.deliveryDueAt)) : {}) }, 'More time declined', `Your client declined. Delivery is still due ${b.deliveryDueAt ? day(b.deliveryDueAt) : 'on the same date'}.`);
    await systemNote(bookingId, SYSTEM_TEXT.extensionDeclined);
  }
  return current(bookingId);
}

/**
 * Client gives more time once the due date passed with nothing delivered: a new date at most
 * DELIVERY_EXTENSION_MAX_DAYS from now, DELIVERY_MORE_TIME_MAX times per booking. An unanswered request is closed.
 */
export async function giveMoreTime(clientId: string, bookingId: string, input: TMoreTimeInput, now = new Date()) {
  const { b, creatorUserId } = await loadParty(bookingId, clientId, 'client');
  const due = b.deliveryDueAt;
  if (!awaitsDelivery(b) || !due) throw new AppError(httpStatus.CONFLICT, 'You can give more time only while a delivery is overdue');
  if (!isOverdue(b, now)) throw codedError(httpStatus.CONFLICT, 'The delivery is not overdue yet', 'NOT_OVERDUE');
  const [max, maxDays] = await Promise.all([rule('DELIVERY_MORE_TIME_MAX'), rule('DELIVERY_EXTENSION_MAX_DAYS')]);
  const given = b.moreTimeGrants ?? 0;
  if (given >= max) throw codedError(httpStatus.CONFLICT, `You have given more time ${max} times already. You can get a full refund.`, 'MORE_TIME_USED');
  const newDueAt = new Date(input.newDueAt);
  if (newDueAt.getTime() <= now.getTime()) throw new AppError(httpStatus.BAD_REQUEST, 'Choose a date in the future');
  if (newDueAt.getTime() > now.getTime() + maxDays * DAY) throw new AppError(httpStatus.BAD_REQUEST, `You can give up to ${maxDays} more days`);

  const id = randomUUID();
  await prisma.$transaction(async (tx) => {
    const res = await tx.booking.updateMany({
      where: { id: bookingId, status: b.status, deliveryDueAt: due, moreTimeGrants: given },
      data: { deliveryDueAt: newDueAt, moreTimeGrants: given + 1, pendingExtensionId: null },
    });
    if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, CHANGED);
    await tx.deliveryExtension.updateMany({ where: { bookingId, status: 'PENDING' }, data: { status: 'CLOSED', answeredAt: now } });
    await tx.deliveryExtension.create({
      data: { id, bookingId, by: 'CLIENT', requestedById: clientId, previousDueAt: due, newDueAt, reason: null, status: 'ACCEPTED', createdAt: now, answeredAt: now },
    });
  });
  tell(creatorUserId, 'booking.more_time_given', { bookingId, extensionId: id, newDueAt: newDueAt.toISOString(), ...dayNote(newDueAt, day(newDueAt)) }, 'Your client gave you more time',
    `Deliver by ${day(newDueAt)}. After that the client can get a full refund.`);
  await systemNote(bookingId, SYSTEM_TEXT.moreTimeGiven(day(newDueAt)));
  return current(bookingId);
}

// ---------- validation ----------

const dueDate = z.string().datetime({ offset: true });
const extensionBody = z.object({ newDueAt: dueDate, reason: z.string().trim().min(1).max(500) });
const moreTimeBody = z.object({ newDueAt: dueDate });

export type TExtensionInput = z.infer<typeof extensionBody>;
export type TMoreTimeInput = z.infer<typeof moreTimeBody>;

export const ExtensionValidation = {
  request: z.object({ body: extensionBody }),
  moreTime: z.object({ body: moreTimeBody }),
};

// ---------- controller ----------

const ok = (res: Parameters<typeof sendResponse>[0], message: string, data: unknown) => sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data });

export const ExtensionController = {
  request: catchAsync(async (req, res) => {
    ok(res, 'Request sent to your client', await requestExtension(await currentUserId(req), req.params.id, req.body));
  }),
  accept: catchAsync(async (req, res) => {
    ok(res, 'More time accepted', await answerExtension(await currentUserId(req), req.params.id, req.params.extId, true));
  }),
  decline: catchAsync(async (req, res) => {
    ok(res, 'More time declined', await answerExtension(await currentUserId(req), req.params.id, req.params.extId, false));
  }),
  moreTime: catchAsync(async (req, res) => {
    ok(res, 'More time given', await giveMoreTime(await currentUserId(req), req.params.id, req.body));
  }),
  refund: catchAsync(async (req, res) => {
    ok(res, 'Refunded in full', await refundUndelivered(req.params.id, { clientId: await currentUserId(req) }));
  }),
};
