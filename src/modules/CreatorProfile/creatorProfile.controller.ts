import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { getGoLive, setNotifyOnOpen } from './creatorGoLive';
import { getLeaveCheck, leaveMakora } from './creatorProfile.leave';
import { getCreatorStats } from './creatorProfile.stats';
import { CreatorProfileService } from './creatorProfile.service';

const create = catchAsync(async (req, res) => {
  respond(res, await CreatorProfileService.create(req.user.id, req.body), 'Creator profile created', httpStatus.CREATED);
});
const getOwn = catchAsync(async (req, res) => {
  respond(res, await CreatorProfileService.getOwnView(req.user.id), 'Creator profile');
});
const update = catchAsync(async (req, res) => {
  respond(res, await CreatorProfileService.update(req.user.id, req.body), 'Creator profile updated');
});
const setOnline = catchAsync(async (req, res) => {
  respond(res, await CreatorProfileService.setOnline(req.user.id, req.body.online), 'Availability updated');
});
const submit = catchAsync(async (req, res) => {
  const profile = await CreatorProfileService.submit(req.user.id);
  respond(res, profile, profile.status === 'APPROVED' ? 'Profile approved' : 'Profile sent for review');
});

const stats = catchAsync(async (req, res) => {
  respond(res, await getCreatorStats(req.user.id), 'Creator stats');
});

const leaveCheck = catchAsync(async (req, res) => {
  respond(res, await getLeaveCheck(req.user.id), 'Leave check');
});
const leave = catchAsync(async (req, res) => {
  respond(res, await leaveMakora(req.user.id), 'You have left Makora as a creator');
});

const goLive = catchAsync(async (req, res) => {
  respond(res, await getGoLive(req.user.id), 'Steps to go live');
});
const notifyOnOpen = catchAsync(async (req, res) => {
  respond(res, await setNotifyOnOpen(req.user.id, req.body.on), 'Saved');
});

export const CreatorProfileController = { goLive, notifyOnOpen, create, getOwn, update, setOnline, submit, stats, leaveCheck, leave };
