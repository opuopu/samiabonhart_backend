import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { InviteService } from './invite.service';

const mine = catchAsync(async (req, res) => respond(res, await InviteService.getMyInvite(req.user.id), 'Your invite code'));
const redeem = catchAsync(async (req, res) =>
  respond(res, await InviteService.redeemInvite(req.user.id, req.body.code), 'Invite redeemed', httpStatus.CREATED));

export const InviteController = { mine, redeem };
