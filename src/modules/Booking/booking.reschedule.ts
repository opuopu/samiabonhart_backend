import httpStatus from 'http-status';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { CREATOR_NOT_FREE, studioBusyLocked } from '../Studio/studio.busy';
import { currentUserId } from './booking.controller';
import { timeNote } from '../Studio/studio.time';
import { fmtWhen, SYSTEM_TEXT, systemNote } from './booking.system';

// BOOK-10: either side proposes a new start; the other side accepts or declines.
// Only while the booking is ACCEPTED, and only one PENDING request per booking.

type Tx = Prisma.TransactionClient;
type TSide = 'client' | 'creator';

async function loadParty(bookingId: string, userId: string) {
  const b = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!b) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  const creator = await prisma.creatorProfile.findUnique({ where: { id: b.creatorId } });
  if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  const side: TSide | null = b.clientId === userId ? 'client' : creator.userId === userId ? 'creator' : null;
  if (!side) throw new AppError(httpStatus.FORBIDDEN, 'Not your booking');
  const otherId = side === 'client' ? creator.userId : b.clientId;
  return { b, side, otherId };
}

function assertAccepted(status: string) {
  if (status !== 'ACCEPTED') throw new AppError(httpStatus.CONFLICT, 'A new time can only be set while the booking is accepted');
}

/**
 * Locks the booking row for this transaction (a no-op update) and checks it is still ACCEPTED.
 * Two requests at the same moment queue here, so the "one pending" check below is safe.
 */
async function lockAccepted(tx: Tx, bookingId: string) {
  const res = await tx.booking.updateMany({ where: { id: bookingId, status: 'ACCEPTED' }, data: { updatedAt: new Date() } });
  if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, 'A new time can only be set while the booking is accepted');
}

/** The creator's Studio calendar already has this time. */
async function assertFree(tx: Tx, b: { creatorId: string; durationMin: number }, startsAt: Date, side: TSide) {
  if (!(await studioBusyLocked(tx, { creatorId: b.creatorId, durationMin: b.durationMin, startsAt }))) return;
  throw new AppError(httpStatus.CONFLICT, side === 'creator' ? 'You already have something at this time' : CREATOR_NOT_FREE);
}

const event = (tx: Tx, bookingId: string, actorId: string, meta: Record<string, unknown>) =>
  tx.bookingEvent.create({ data: { bookingId, from: 'ACCEPTED', to: 'ACCEPTED', actorId, meta: { reschedule: meta } as Prisma.InputJsonValue } });

function pendingOf(tx: Tx | typeof prisma, bookingId: string) {
  return tx.rescheduleRequest.findFirst({ where: { bookingId, status: 'PENDING' } });
}

/** The pending request, if any, and whether the viewer is the one who asked. */
export async function getPending(userId: string, bookingId: string) {
  const { b } = await loadParty(bookingId, userId);
  const r = b.status === 'ACCEPTED' ? await pendingOf(prisma, bookingId) : null;
  return r ? { id: r.id, proposedStart: r.proposedStart, createdAt: r.createdAt, mine: r.requestedById === userId } : null;
}

export async function propose(userId: string, bookingId: string, proposedStart: Date, now = new Date()) {
  const { b, side, otherId } = await loadParty(bookingId, userId);
  assertAccepted(b.status);
  if (proposedStart.getTime() <= now.getTime()) throw new AppError(httpStatus.BAD_REQUEST, 'The new time must be in the future');
  if (proposedStart.getTime() === b.startsAt.getTime()) throw new AppError(httpStatus.BAD_REQUEST, 'Pick a different time');

  const created = await prisma.$transaction(async (tx) => {
    await lockAccepted(tx, bookingId);
    if (await pendingOf(tx, bookingId)) throw new AppError(httpStatus.CONFLICT, 'A new time is already waiting for an answer');
    await assertFree(tx, b, proposedStart, side);
    const r = await tx.rescheduleRequest.create({ data: { bookingId, proposedStart, requestedById: userId } });
    await event(tx, bookingId, userId, { action: 'proposed', requestId: r.id, proposedStart: proposedStart.toISOString() });
    return r;
  });

  const when = fmtWhen(proposedStart);
  await systemNote(bookingId, SYSTEM_TEXT.rescheduleProposed(when));
  tell(otherId, 'booking.reschedule_requested', { bookingId, requestId: created.id, ...timeNote(proposedStart, when) }, 'New time proposed', `A new time was proposed: ${when}. Accept or decline it in the booking.`);
  return created;
}

export async function respond(userId: string, bookingId: string, answer: 'accept' | 'decline', now = new Date()) {
  const { b, side } = await loadParty(bookingId, userId);
  assertAccepted(b.status);
  const r = await pendingOf(prisma, bookingId);
  if (!r) throw new AppError(httpStatus.NOT_FOUND, 'No new time is waiting for an answer');
  if (r.requestedById === userId) throw new AppError(httpStatus.FORBIDDEN, 'The other side answers your request');
  if (answer === 'accept' && r.proposedStart.getTime() <= now.getTime()) {
    throw new AppError(httpStatus.CONFLICT, 'That time has passed. Propose a new one.');
  }

  await prisma.$transaction(async (tx) => {
    await lockAccepted(tx, bookingId);
    // The calendar may have filled up since it was proposed. A creator who says yes decides about their own time.
    if (answer === 'accept' && side === 'client') await assertFree(tx, b, r.proposedStart, side);
    const status = answer === 'accept' ? 'ACCEPTED' : 'DECLINED';
    const done = await tx.rescheduleRequest.updateMany({ where: { id: r.id, status: 'PENDING' }, data: { status, respondedAt: now } });
    if (done.count !== 1) throw new AppError(httpStatus.CONFLICT, 'This request changed, reload and try again');
    if (answer === 'accept') {
      await tx.booking.updateMany({ where: { id: bookingId, status: 'ACCEPTED' }, data: { startsAt: r.proposedStart } });
    }
    await event(tx, bookingId, userId, {
      action: answer === 'accept' ? 'accepted' : 'declined',
      requestId: r.id,
      ...(answer === 'accept' ? { previousStart: b.startsAt.toISOString(), proposedStart: r.proposedStart.toISOString() } : {}),
    });
  });

  const when = fmtWhen(r.proposedStart);
  const p = { bookingId, requestId: r.id };
  if (answer === 'accept') {
    await systemNote(bookingId, SYSTEM_TEXT.rescheduleAccepted(when));
    tell(r.requestedById, 'booking.reschedule_accepted', { ...p, ...timeNote(r.proposedStart, when) }, 'New time accepted', `Your booking is now at ${when}.`);
  } else {
    await systemNote(bookingId, SYSTEM_TEXT.rescheduleDeclined);
    tell(r.requestedById, 'booking.reschedule_declined', p, 'New time declined', 'The booking keeps its original time.');
  }
  return { status: answer === 'accept' ? 'ACCEPTED' : 'DECLINED', startsAt: answer === 'accept' ? r.proposedStart : b.startsAt };
}

/** The person who asked withdraws their own pending request. */
export async function withdraw(userId: string, bookingId: string, now = new Date()) {
  const { otherId } = await loadParty(bookingId, userId);
  const r = await pendingOf(prisma, bookingId);
  if (!r) throw new AppError(httpStatus.NOT_FOUND, 'No new time is waiting for an answer');
  if (r.requestedById !== userId) throw new AppError(httpStatus.FORBIDDEN, 'Only the person who asked can withdraw it');
  await prisma.$transaction(async (tx) => {
    const done = await tx.rescheduleRequest.updateMany({ where: { id: r.id, status: 'PENDING' }, data: { status: 'CANCELLED', respondedAt: now } });
    if (done.count !== 1) throw new AppError(httpStatus.CONFLICT, 'This request changed, reload and try again');
    await event(tx, bookingId, userId, { action: 'withdrawn', requestId: r.id });
  });
  await systemNote(bookingId, SYSTEM_TEXT.rescheduleCancelled);
  tell(otherId, 'booking.reschedule_withdrawn', { bookingId, requestId: r.id }, 'New time withdrawn', 'The request for a new time was withdrawn.');
}

// ---------- HTTP ----------

export const RescheduleValidation = {
  propose: z.object({ body: z.object({ proposedStart: z.string().datetime({ offset: true }) }) }),
};

const ok = (res: Parameters<typeof sendResponse>[0], message: string, data: unknown) =>
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data });

export const RescheduleController = {
  get: catchAsync(async (req, res) => {
    ok(res, 'Reschedule request', await getPending(await currentUserId(req), req.params.id));
  }),
  propose: catchAsync(async (req, res) => {
    const r = await propose(await currentUserId(req), req.params.id, new Date(req.body.proposedStart));
    sendResponse(res, { statusCode: httpStatus.CREATED, success: true, message: 'New time proposed', data: r });
  }),
  accept: catchAsync(async (req, res) => {
    ok(res, 'New time accepted', await respond(await currentUserId(req), req.params.id, 'accept'));
  }),
  decline: catchAsync(async (req, res) => {
    ok(res, 'New time declined', await respond(await currentUserId(req), req.params.id, 'decline'));
  }),
  withdraw: catchAsync(async (req, res) => {
    await withdraw(await currentUserId(req), req.params.id);
    ok(res, 'Request withdrawn', null);
  }),
};
