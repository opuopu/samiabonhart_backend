import { Request } from 'express';
import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { upgradeGuard } from '../../lib/upgrade';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as BookingService from './booking.service';
import { windowQuery } from './booking.validation';
import { quoteWindow } from './booking.window';

/** User id from the access token (falls back to an email lookup for older tokens). */
export async function currentUserId(req: Request): Promise<string> {
  if (typeof req.user?.id === 'string') return req.user.id;
  const user = req.user?.email ? await prisma.user.findUnique({ where: { email: req.user.email } }) : null;
  if (!user) throw new AppError(httpStatus.UNAUTHORIZED, 'You are not authorized!');
  return user.id;
}

const ok = (res: Parameters<typeof sendResponse>[0], message: string, data: unknown, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });

export const BookingController = {
  responseWindow: catchAsync(async (req, res) => {
    const q = await windowQuery.parseAsync({ kind: req.query.kind, startsAt: req.query.startsAt });
    ok(res, 'Response window', await quoteWindow(q.kind, q.startsAt ? new Date(q.startsAt) : null));
  }),
  request: upgradeGuard(async (req, res) => {
    const data = await BookingService.requestBooking(await currentUserId(req), req.body);
    ok(res, 'Booking requested', data, httpStatus.CREATED);
  }),
  list: catchAsync(async (req, res) => {
    const as = req.query.as === 'creator' ? 'creator' : 'client';
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const { data, total } = await BookingService.listBookings(await currentUserId(req), as, page, limit);
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Bookings',
      data,
      meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
    });
  }),
  get: catchAsync(async (req, res) => {
    ok(res, 'Booking', await BookingService.getBooking(await currentUserId(req), req.params.id));
  }),
  paymentSecret: catchAsync(async (req, res) => {
    ok(res, 'Payment secret', await BookingService.getPaymentSecret(await currentUserId(req), req.params.id));
  }),
  cancelQuote: catchAsync(async (req, res) => {
    ok(res, 'Cancellation quote', await BookingService.quoteClientCancel(await currentUserId(req), req.params.id));
  }),
  cancel: catchAsync(async (req, res) => {
    ok(res, 'Booking cancelled', await BookingService.cancelByClient(await currentUserId(req), req.params.id));
  }),
  noShow: catchAsync(async (req, res) => {
    await BookingService.reportNoShow(await currentUserId(req), req.params.id);
    ok(res, 'No-show reported, full refund on its way', null);
  }),
  approve: catchAsync(async (req, res) => {
    await BookingService.approve(await currentUserId(req), req.params.id);
    ok(res, 'Approved, payment released', null);
  }),
  report: catchAsync(async (req, res) => {
    const userId = await currentUserId(req);
    await BookingService.openDispute(userId, req.params.id, req.body.reason, { asClientId: userId });
    ok(res, 'Problem reported, payment paused', null);
  }),
  requestChange: catchAsync(async (req, res) => {
    const data = await BookingService.requestChange(await currentUserId(req), req.params.id, req.body);
    ok(res, 'Change requested, payment stays on hold', data);
  }),
  accept: catchAsync(async (req, res) => {
    await BookingService.accept(await currentUserId(req), req.params.id, new Date(), { arrivalMinutes: req.body?.arrivalMinutes });
    ok(res, 'Booking accepted', null);
  }),
  decline: catchAsync(async (req, res) => {
    await BookingService.decline(await currentUserId(req), req.params.id);
    ok(res, 'Booking declined', null);
  }),
  creatorCancel: catchAsync(async (req, res) => {
    await BookingService.cancelByCreator(await currentUserId(req), req.params.id, req.body);
    ok(res, 'Booking cancelled, client fully refunded', null);
  }),
  onTheWay: catchAsync(async (req, res) => {
    await BookingService.onTheWay(await currentUserId(req), req.params.id);
    ok(res, 'On the way', null);
  }),
  checkIn: catchAsync(async (req, res) => {
    await BookingService.checkIn(await currentUserId(req), req.params.id, req.body.code);
    ok(res, 'Checked in, session started', null);
  }),
  clientNoShow: catchAsync(async (req, res) => {
    const data = await BookingService.markClientNoShow(await currentUserId(req), req.params.id, req.body);
    ok(res, 'Client no-show recorded, your payout is scheduled', data);
  }),
  deliver: catchAsync(async (req, res) => {
    ok(res, 'Delivered', await BookingService.deliver(await currentUserId(req), req.params.id, req.body));
  }),
};
