import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { ProfileViewService } from '../ProfileView/profileView.service';
import { UpgradeRequiredError } from './discovery.constant';
import { DiscoveryService } from './discovery.service';
import { availabilityQuerySchema, creatorsQuerySchema, searchQuerySchema } from './discovery.validation';

/** 402 body the app reads to open the Plus paywall. */
export function sendUpgrade(res: Response, err: UpgradeRequiredError) {
  res.status(httpStatus.PAYMENT_REQUIRED).json({
    success: false,
    message: err.message,
    data: { upgrade: true },
    upgrade: true,
  });
}

const guard =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  catchAsync(async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (e instanceof UpgradeRequiredError) return sendUpgrade(res, e);
      throw e;
    }
  });

const creators = guard(async (req, res) => {
  const q = creatorsQuerySchema.parse(req.query);
  const data = await DiscoveryService.creators(req.user.id, q);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Creators retrieved', data });
});

const search = guard(async (req, res) => {
  const q = searchQuerySchema.parse(req.query);
  const data = await DiscoveryService.search(req.user.id, q);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Search results', data });
});

const getCreator = guard(async (req, res) => {
  const data = await DiscoveryService.getCreator(req.user.id, req.params.id);
  await ProfileViewService.record(req.user.id, req.params.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Creator retrieved', data });
});

const availability = catchAsync(async (req, res) => {
  const { date } = availabilityQuerySchema.parse(req.query);
  const data = await DiscoveryService.getAvailability(req.params.id, date);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Availability retrieved', data });
});

const cities = catchAsync(async (_req, res) => {
  const data = await DiscoveryService.listCities();
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Cities retrieved', data });
});

export const DiscoveryController = { creators, search, getCreator, cities, availability };
