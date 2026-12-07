import { Buffer } from 'buffer';
import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { VerificationService } from './verification.service';

const startSession = catchAsync(async (req: Request, res: Response) => {
  const data = await VerificationService.startSession(req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'ID check ready', data });
});

const getStatus = catchAsync(async (req: Request, res: Response) => {
  const data = await VerificationService.getStatus(req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'ID check status', data });
});

const webhook = catchAsync(async (req: Request, res: Response) => {
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  const result = await VerificationService.handleWebhook(rawBody, req.header('persona-signature'));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: result, data: { result } });
});

export const VerificationController = { startSession, getStatus, webhook };
