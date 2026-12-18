import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { ProfileService } from './profile.service';

const getMe = catchAsync(async (req, res) => respond(res, await ProfileService.getMe(req.user.id), 'Your profile'));
const getMyStats = catchAsync(async (req, res) => respond(res, await ProfileService.getMyStats(req.user.id), 'Your client stats'));
const updateMe = catchAsync(async (req, res) =>
  respond(res, await ProfileService.updateMe(req.user.id, req.body), 'Profile updated'));
const updateSettings = catchAsync(async (req, res) =>
  respond(res, await ProfileService.updateSettings(req.user.id, req.body), 'Settings updated'));
const getPublic = catchAsync(async (req, res) =>
  respond(res, await ProfileService.getPublicByHandle(req.user.id, req.params.handle), 'Profile'));
const getInspiration = catchAsync(async (req, res) =>
  respond(res, await ProfileService.getInspiration(req.user.id), 'Inspiration board'));

const listInspirationItems = catchAsync(async (req, res) =>
  respond(res, await ProfileService.listInspirationItems(req.user.id), 'Inspiration items'));
const addInspiration = catchAsync(async (req, res) =>
  respond(res, await ProfileService.addInspiration(req.user.id, req.body), 'Added to inspiration', 201));
const removeInspiration = catchAsync(async (req, res) =>
  respond(res, await ProfileService.removeInspiration(req.user.id, req.params.id), 'Removed from inspiration'));

export const ProfileController = {
  getMe, getMyStats, updateMe, updateSettings, getPublic, getInspiration, listInspirationItems, addInspiration, removeInspiration,
};
