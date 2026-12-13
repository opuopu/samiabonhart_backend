import { Request, Response } from 'express';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { MetricsService } from './metrics.service';
import { metricsQuery } from './metrics.validation';

/** Admin and SUPPORT may read (mounted under /admin after adminOnly). */
const metrics = catchAsync(async (req: Request, res: Response) =>
  respond(res, await MetricsService.getMetrics(metricsQuery.parse(req.query)), 'Metrics'));

export const MetricsController = { metrics };
