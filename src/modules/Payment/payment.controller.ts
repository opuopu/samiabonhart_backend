import { Request } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { currentUserId } from '../Booking/booking.controller';
import * as PaymentService from './payment.service';

export const PaymentController = {
  onboarding: catchAsync(async (req, res) => {
    const data = await PaymentService.onboardingLink(await currentUserId(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Onboarding link', data });
  }),
  status: catchAsync(async (req, res) => {
    const data = await PaymentService.payoutStatus(await currentUserId(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Payout status', data });
  }),
  webhook: catchAsync(async (req, res) => {
    const raw = (req as Request & { rawBody?: Buffer }).rawBody;
    const event = PaymentService.verifyWebhook(raw, req.header('stripe-signature'));
    const applied = await PaymentService.handleStripeEvent(event);
    res.status(httpStatus.OK).json({ received: true, applied });
  }),
};
