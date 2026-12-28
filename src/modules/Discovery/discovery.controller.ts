import httpStatus from 'http-status';
import { pageMeta } from '../../lib/pagination';
import { upgradeGuard as guard } from '../../lib/upgrade';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { ProfileViewService } from '../ProfileView/profileView.service';
import { remoteCreators } from './discovery.remote';
import { DiscoveryService } from './discovery.service';
import { markSeen } from './discovery.emptyState';
import { smartSearch as runSmartSearch } from './discovery.smart';
import { availabilityQuerySchema, creatorsQuerySchema, emptyStateSeenSchema, featuredQuerySchema, remoteQuerySchema, searchQuerySchema, smartSearchSchema } from './discovery.validation';

const creators = guard(async (req, res) => {
  const q = creatorsQuerySchema.parse(req.query);
  const data = await DiscoveryService.creators(req.user.id, q);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Creators retrieved', data });
});

const featured = guard(async (req, res) => {
  const q = featuredQuerySchema.parse(req.query);
  const data = await DiscoveryService.featured(req.user.id, q);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Featured creators retrieved', data });
});

const remote = catchAsync(async (req, res) => {
  const q = remoteQuerySchema.parse(req.query);
  const { rows, total, page } = await remoteCreators(req.user.id, q);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Remote creators retrieved', data: rows, meta: pageMeta(page, total) });
});

const search = guard(async (req, res) => {
  const q = searchQuerySchema.parse(req.query);
  const data = await DiscoveryService.search(req.user.id, q);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Search results', data });
});

const smartSearch = guard(async (req, res) => {
  const body = smartSearchSchema.parse(req.body ?? {});
  const data = await runSmartSearch(req.user.id, body);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Search results', data });
});

const getCreator = guard(async (req, res) => {
  const data = await DiscoveryService.getCreator(req.user.id, req.params.id);
  await ProfileViewService.record(req.user.id, req.params.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Creator retrieved', data });
});

const availability = catchAsync(async (req, res) => {
  const { date } = availabilityQuerySchema.parse(req.query);
  const data = await DiscoveryService.getAvailability(req.params.id, date, new Date(), req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Availability retrieved', data });
});

const cities = catchAsync(async (_req, res) => {
  const data = await DiscoveryService.listCities();
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Cities retrieved', data });
});

const emptyStateSeen = catchAsync(async (req, res) => {
  const { placeName } = emptyStateSeenSchema.parse(req.body ?? {});
  const data = await markSeen(req.user.id, placeName);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Recorded', data });
});

export const DiscoveryController = { emptyStateSeen, creators, featured, remote, search, smartSearch, getCreator, cities, availability };
