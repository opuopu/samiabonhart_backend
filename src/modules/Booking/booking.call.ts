import { createHash } from 'crypto';
import httpStatus from 'http-status';
import type { Booking, BookingStatus, Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { notify } from '../../lib/notify';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { isBlockedEitherWay } from '../Message/message.service';
import { isRemote } from '../Offer/offer.remote';
import { SEEN_BY_CREATOR } from './booking.constant';
import { currentUserId } from './booking.controller';
import { DailyClient, isDailyConfigured } from './booking.daily';
import { rule } from './booking.rules';

// In-app video and audio calls (ADR-0023). Joining a call never changes the booking or moves money.
// The first join of each side is kept in the booking history, as proof for the no-show rule.

const MINUTE = 60_000;
const CALL_STATUSES: BookingStatus[] = ['ACCEPTED', 'ON_THE_WAY', 'STARTED'];

type TCallBooking = Pick<Booking, 'format' | 'status' | 'startsAt' | 'durationMin'>;

/** When the call is open. null when this booking has no call. */
export function callWindow(b: TCallBooking, openBeforeMin: number, graceAfterMin: number) {
  if (!isRemote(b.format) || !CALL_STATUSES.includes(b.status)) return null;
  const start = b.startsAt.getTime();
  return {
    opensAt: new Date(start - openBeforeMin * MINUTE),
    closesAt: new Date(start + (b.durationMin + graceAfterMin) * MINUTE),
    audioOnly: b.format === 'AUDIO',
  };
}

/** `call` in every booking view. The rules are only read for a booking that has a call. */
export async function callInfo(b: TCallBooking) {
  if (!callWindow(b, 0, 0)) return null;
  const [before, after] = await Promise.all([rule('CALL_OPEN_BEFORE_MIN'), rule('CALL_GRACE_AFTER_MIN')]);
  return callWindow(b, before, after);
}

/** A moved booking gets a new room, and the name tells nothing about the booking. */
export const roomNameOf = (b: Pick<Booking, 'id' | 'startsAt'>) =>
  createHash('sha256').update(`${b.id}:${b.startsAt.getTime()}`).digest('hex').slice(0, 40);

const notFound = () => new AppError(httpStatus.NOT_FOUND, 'Booking not found');

/** The booking with both sides. 404 for anyone else, and for a creator who may not see this request. */
async function loadForCall(bookingId: string, userId: string) {
  const b = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!b) throw notFound();
  const creator = await prisma.creatorProfile.findUnique({ where: { id: b.creatorId }, select: { userId: true, displayName: true } });
  if (!creator) throw notFound();
  if (b.clientId === userId) {
    const me = await prisma.user.findUnique({ where: { id: userId }, select: { displayName: true } });
    return { b, otherId: creator.userId, name: me?.displayName || 'Client', callerName: me?.displayName || 'Your client' };
  }
  if (creator.userId !== userId) throw notFound();
  if ((await prisma.booking.count({ where: { id: b.id, ...SEEN_BY_CREATOR } })) === 0) throw notFound();
  return { b, otherId: b.clientId, name: creator.displayName || 'Creator', callerName: creator.displayName || 'Your creator' };
}

/** Who asked to join the call at the current start time. A moved booking starts empty. */
export async function callJoiners(b: Pick<Booking, 'id' | 'startsAt'>) {
  const events = await prisma.bookingEvent.findMany({ where: { bookingId: b.id } });
  const start = b.startsAt.toISOString();
  return new Set(events.filter((e) => (e.meta as { callJoin?: string } | null)?.callJoin === start).map((e) => e.actorId));
}

/** Keeps the first join of this person, and then calls the other side in if they are not there yet. */
async function recordJoin(b: Pick<Booking, 'id' | 'startsAt' | 'status'>, userId: string, now: Date, other: { id: string; callerName: string; until: Date }) {
  const joined = await callJoiners(b);
  if (joined.has(userId)) return;
  const meta: Prisma.InputJsonObject = { callJoin: b.startsAt.toISOString() };
  await prisma.bookingEvent.create({ data: { bookingId: b.id, from: b.status, to: b.status, actorId: userId, meta, at: now } });
  if (joined.has(other.id)) return;
  void notify(other.id, 'booking.call_joined', { bookingId: b.id }, {
    title: `${other.callerName} is in the call`,
    body: 'Join now from your booking.',
    urgent: true,
    email: false,
    expiresAt: other.until,
  }).catch((err) => logger.warn({ err, bookingId: b.id }, 'call notification failed'));
}

/** A client no-show on a call pays the creator in full, so the creator must have joined and the client must not have. */
export async function assertClientMissedCall(b: Pick<Booking, 'id' | 'startsAt' | 'clientId'>, creatorUserId: string) {
  const joined = await callJoiners(b);
  if (!joined.has(creatorUserId)) throw new AppError(httpStatus.CONFLICT, 'Join the call first. You can only report a no-show after you waited in the call.');
  if (joined.has(b.clientId)) throw new AppError(httpStatus.CONFLICT, 'Your client joined this call, so it is not a no-show. Contact support from Help if something went wrong.');
}

export async function joinCall(userId: string, bookingId: string, now = new Date()) {
  const { b, otherId, name, callerName } = await loadForCall(bookingId, userId);
  if (await isBlockedEitherWay(userId, otherId)) throw new AppError(httpStatus.FORBIDDEN, 'You cannot call this person');
  if (!isRemote(b.format)) throw new AppError(httpStatus.CONFLICT, 'This booking is in person, it has no call');
  const call = await callInfo(b);
  if (!call) throw new AppError(httpStatus.CONFLICT, 'This booking has no open call');
  if (now < call.opensAt) {
    const min = Math.round((b.startsAt.getTime() - call.opensAt.getTime()) / MINUTE);
    throw new AppError(httpStatus.CONFLICT, `The call opens ${min} minutes before the start`);
  }
  if (now >= call.closesAt) throw new AppError(httpStatus.CONFLICT, 'This call has ended');
  if (!isDailyConfigured()) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Calls are not set up yet.');

  const room = roomNameOf(b);
  const w = {
    nbf: Math.floor(call.opensAt.getTime() / 1000),
    exp: Math.ceil(call.closesAt.getTime() / 1000),
    audioOnly: call.audioOnly,
  };
  const roomUrl = await DailyClient.ensureRoom(room, w);
  const token = await DailyClient.createToken(room, { id: userId, name }, w);
  await recordJoin(b, userId, now, { id: otherId, callerName, until: call.closesAt });
  return { roomUrl, token, audioOnly: call.audioOnly, endsAt: call.closesAt };
}

export const CallController = {
  join: catchAsync(async (req, res) => {
    const data = await joinCall(await currentUserId(req), req.params.id);
    res.setHeader('Cache-Control', 'no-store');
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Call ready', data });
  }),
};
