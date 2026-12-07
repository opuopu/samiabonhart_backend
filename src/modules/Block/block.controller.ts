import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { BlockService } from './block.service';

const list = catchAsync(async (req, res) => {
  const data = await BlockService.list(req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Blocked users', data });
});
const block = catchAsync(async (req, res) => {
  const data = await BlockService.block(req.user.id, req.params.userId);
  sendResponse(res, { statusCode: httpStatus.CREATED, success: true, message: 'User blocked', data });
});
const unblock = catchAsync(async (req, res) => {
  const data = await BlockService.unblock(req.user.id, req.params.userId);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'User unblocked', data });
});

export const BlockController = { list, block, unblock };
