import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { getCreatorStats } from './creatorProfile.stats';
import { CreatorProfileService } from './creatorProfile.service';

const create = catchAsync(async (req, res) => {
  respond(res, await CreatorProfileService.create(req.user.id, req.body), 'Creator profile created', httpStatus.CREATED);
});
const getOwn = catchAsync(async (req, res) => {
  respond(res, await CreatorProfileService.getOwn(req.user.id), 'Creator profile');
});
const update = catchAsync(async (req, res) => {
  respond(res, await CreatorProfileService.update(req.user.id, req.body), 'Creator profile updated');
});
const setOnline = catchAsync(async (req, res) => {
  respond(res, await CreatorProfileService.setOnline(req.user.id, req.body.online), 'Availability updated');
});
const submit = catchAsync(async (req, res) => {
  respond(res, await CreatorProfileService.submit(req.user.id), 'Profile sent for review');
});

const stats = catchAsync(async (req, res) => {
  respond(res, await getCreatorStats(req.user.id), 'Creator stats');
});

export const CreatorProfileController = { create, getOwn, update, setOnline, submit, stats };
