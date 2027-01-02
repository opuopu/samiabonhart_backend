import { Request } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { pageMeta, parsePage } from '../../lib/pagination';
import { currentUserId } from '../Booking/booking.controller';
import { getEarnings, getPayouts } from './payment.earnings';
import { getDefaultCard, listSavedCards, removeSavedCard } from './payment.customer';
import { getReceipt, listReceipts } from './payment.receipts';
import { getSeatReceipt, listSeatReceipts } from './payment.seatReceipts';
import * as PaymentService from './payment.service';
import { startTipPayment } from './payment.tips';

export const PaymentController = {
  onboarding: catchAsync(async (req, res) => {
    const data = await PaymentService.onboardingLink(await currentUserId(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Onboarding link', data });
  }),
  status: catchAsync(async (req, res) => {
    const data = await PaymentService.payoutStatus(await currentUserId(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Payout status', data });
  }),
  receipts: catchAsync(async (req, res) => {
    const page = parsePage(req.query, 50);
    const { data, total } = await listReceipts(await currentUserId(req), page);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Receipts', data, meta: pageMeta(page, total) });
  }),
  seatReceipts: catchAsync(async (req, res) => {
    const page = parsePage(req.query, 50);
    const { data, total } = await listSeatReceipts(await currentUserId(req), page);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Receipts', data, meta: pageMeta(page, total) });
  }),
  seatReceipt: catchAsync(async (req, res) => {
    const data = await getSeatReceipt(await currentUserId(req), req.params.id);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Receipt', data });
  }),
  receipt: catchAsync(async (req, res) => {
    const data = await getReceipt(await currentUserId(req), req.params.id);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Receipt', data });
  }),
  earnings: catchAsync(async (req, res) => {
    const data = await getEarnings(await currentUserId(req), Number(req.query.weeks) || 8);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Earnings', data });
  }),
  payouts: catchAsync(async (req, res) => {
    const page = parsePage(req.query, 50);
    const { total, ...data } = await getPayouts(await currentUserId(req), page);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Payouts', data, meta: pageMeta(page, total) });
  }),
  tip: catchAsync(async (req, res) => {
    const data = await startTipPayment(await currentUserId(req), req.body.bookingId, req.body.tipCents);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Tip payment', data });
  }),
  methods: catchAsync(async (req, res) => {
    const data = await listSavedCards(await currentUserId(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Saved cards', data });
  }),
  defaultMethod: catchAsync(async (req, res) => {
    const data = await getDefaultCard(await currentUserId(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Default card', data });
  }),
  removeMethod: catchAsync(async (req, res) => {
    const data = await removeSavedCard(await currentUserId(req), req.params.id);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Card removed', data });
  }),
  webhook: catchAsync(async (req, res) => {
    const raw = (req as Request & { rawBody?: Buffer }).rawBody;
    const event = PaymentService.verifyWebhook(raw, req.header('stripe-signature'));
    const applied = await PaymentService.handleStripeEvent(event);
    res.status(httpStatus.OK).json({ received: true, applied });
  }),
};
