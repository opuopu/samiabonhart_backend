import type { Request } from 'express';
import rateLimit from 'express-rate-limit';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { currentUserId } from '../Booking/booking.controller';
import { confirmBookingPayment, confirmChatOfferPayment, confirmSeat, confirmTip } from './payment.confirm';

/** Each call may ask Stripe. Enough for an app that polls for a few seconds after paying. Per user, all kinds together. */
const limit = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `confirm-payment:${req.user.id}`,
  message: { success: false, message: 'Too many requests. Please wait and try again.', code: 'RATE_LIMITED' },
});

const handler = (run: (userId: string, req: Request) => Promise<unknown>) => [
  limit,
  catchAsync(async (req, res) => {
    respond(res, await run(await currentUserId(req), req), 'Payment status');
  }),
];

/** Route handlers, to mount after auth(). No body is read, except the booking id of a tip. */
export const ConfirmPayment = {
  booking: handler((userId, req) => confirmBookingPayment(userId, req.params.id)),
  chatOffer: handler((userId, req) => confirmChatOfferPayment(userId, req.params.id)),
  meetup: handler((userId, req) => confirmSeat(userId, 'meetup', req.params.id)),
  workshop: handler((userId, req) => confirmSeat(userId, 'workshop', req.params.id)),
  tip: handler((userId, req) => confirmTip(userId, req.body.bookingId)),
};
