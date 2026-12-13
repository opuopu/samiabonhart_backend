import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { AnalyticsService } from './analytics.service';

const lockedTap = catchAsync(async (req: Request, res: Response) =>
  respond(res, await AnalyticsService.recordLockedTap(req.user.id, req.body?.source), 'Recorded', httpStatus.CREATED));

export const AnalyticsController = { lockedTap };
