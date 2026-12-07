import { randomBytes } from 'crypto';
import httpStatus from 'http-status';
import config from '../../config';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { ACTIVE_STATUSES } from './booking.constant';
import { currentUserId } from './booking.controller';

// BOOK-12: a client or creator shares the booking with a friend through a link.
// The public view never shows the address, price, codes or contact details.

const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

export const shareUrl = (token: string) => `${config.site_url}/b/${token}`;

async function loadOwn(bookingId: string, userId: string) {
  const b = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!b) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  if (b.clientId === userId) return b;
  const creator = await prisma.creatorProfile.findUnique({ where: { id: b.creatorId } });
  // The creator only knows about a booking once it is accepted.
  if (creator?.userId === userId && b.status !== 'REQUESTED') return b;
  throw new AppError(httpStatus.FORBIDDEN, 'Not your booking');
}

/** Returns the existing link, or makes one. Only for bookings that are still on. */
export async function createShare(userId: string, bookingId: string) {
  const b = await loadOwn(bookingId, userId);
  if (!ACTIVE_STATUSES.includes(b.status)) throw new AppError(httpStatus.CONFLICT, 'Only upcoming bookings can be shared');
  if (b.shareToken) return { token: b.shareToken, url: shareUrl(b.shareToken) };
  const token = randomBytes(24).toString('base64url');
  const res = await prisma.booking.updateMany({ where: { id: bookingId, shareToken: null }, data: { shareToken: token } });
  if (res.count !== 1) {
    // Someone shared it at the same moment: hand back their link.
    const again = await prisma.booking.findUnique({ where: { id: bookingId } });
    if (!again?.shareToken) throw new AppError(httpStatus.CONFLICT, 'Try again');
    return { token: again.shareToken, url: shareUrl(again.shareToken) };
  }
  return { token, url: shareUrl(token) };
}

/** Old links stop working at once. */
export async function revokeShare(userId: string, bookingId: string) {
  await loadOwn(bookingId, userId);
  await prisma.booking.updateMany({ where: { id: bookingId }, data: { shareToken: null } });
}

/** Public, no login. Safe fields only. */
export async function getShared(token: string) {
  if (!TOKEN_RE.test(token)) throw new AppError(httpStatus.NOT_FOUND, 'Link not found');
  const b = await prisma.booking.findUnique({
    where: { shareToken: token },
    select: { startsAt: true, status: true, creatorId: true },
  });
  if (!b) throw new AppError(httpStatus.NOT_FOUND, 'Link not found');
  const creator = await prisma.creatorProfile.findUnique({
    where: { id: b.creatorId },
    select: { displayName: true, city: true, user: { select: { avatarUrl: true } } },
  });
  const firstName = (creator?.displayName ?? '').trim().split(/\s+/)[0] || 'Your creator';
  return {
    creator: { firstName, photoUrl: creator?.user?.avatarUrl ?? null },
    startsAt: b.startsAt,
    city: creator?.city ?? null,
    status: b.status,
  };
}

// ---------- HTTP ----------

export const ShareController = {
  create: catchAsync(async (req, res) => {
    const data = await createShare(await currentUserId(req), req.params.id);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Share link', data });
  }),
  revoke: catchAsync(async (req, res) => {
    await revokeShare(await currentUserId(req), req.params.id);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Share link turned off', data: null });
  }),
  getPublic: catchAsync(async (req, res) => {
    const data = await getShared(String(req.params.token));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Shared booking', data });
  }),
};
