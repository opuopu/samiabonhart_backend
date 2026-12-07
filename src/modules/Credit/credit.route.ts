import { Router } from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { currentUserId } from '../Booking/booking.controller';
import { USER_ROLE } from '../User/user.utils';
import { getWallet, redeemPromo } from './credit.service';

const router = Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);
const redeemSchema = z.object({ body: z.object({ code: z.string().min(2).max(40) }) });

router.get(
  '/',
  anyUser,
  catchAsync(async (req, res) => {
    const data = await getWallet(await currentUserId(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Makora credit', data });
  }),
);

router.post(
  '/redeem',
  anyUser,
  validateRequest(redeemSchema),
  catchAsync(async (req, res) => {
    const data = await redeemPromo(await currentUserId(req), req.body.code);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Promo code applied', data });
  }),
);

export const CreditRoutes = router;
