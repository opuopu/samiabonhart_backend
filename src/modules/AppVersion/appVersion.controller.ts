import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { AppVersionService } from './appVersion.service';

const getVersion = catchAsync(async (_req: Request, res: Response) => {
  const data = await AppVersionService.getMinVersions();
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Minimum app versions', data });
});

export const AppVersionController = { getVersion };
