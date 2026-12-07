import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { StrikeService } from './strike.service';

const mine = catchAsync(async (req, res) => {
  const data = await StrikeService.mine(req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Strikes', data });
});

const summary = catchAsync(async (req, res) => {
  const data = await StrikeService.summary(req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Account standing', data });
});

export const StrikeController = { mine, summary };
