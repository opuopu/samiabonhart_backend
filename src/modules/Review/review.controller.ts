import httpStatus from 'http-status';
import { parsePage, pageMeta } from '../../lib/pagination';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { ReviewService } from './review.service';

const create = catchAsync(async (req, res) => {
  const data = await ReviewService.create(req.user.id, req.body);
  sendResponse(res, { statusCode: httpStatus.CREATED, success: true, message: 'Review posted', data });
});
const reply = catchAsync(async (req, res) => {
  const data = await ReviewService.reply(req.user.id, req.params.id, req.body.reply);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Reply saved', data });
});
const listForCreator = catchAsync(async (req, res) => {
  const p = parsePage(req.query);
  const { rows, total } = await ReviewService.listForCreator(req.user.id, req.params.creatorId, p);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Reviews', data: rows, meta: pageMeta(p, total) });
});

export const ReviewController = { create, reply, listForCreator };
