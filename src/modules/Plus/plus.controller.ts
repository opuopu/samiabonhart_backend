import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { PlusService } from './plus.service';

const webhook = catchAsync(async (req: Request, res: Response) => {
  const result = await PlusService.handleWebhook(req.header('authorization'), req.body);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: result, data: { result } });
});

const getStatus = catchAsync(async (req: Request, res: Response) => {
  const data = await PlusService.getStatus(req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Plus status', data });
});

const sync = catchAsync(async (req: Request, res: Response) => {
  const data = await PlusService.sync(req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Plus synced', data });
});

export const PlusController = { webhook, getStatus, sync };
