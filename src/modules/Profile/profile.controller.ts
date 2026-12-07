import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { ProfileService } from './profile.service';

const getMe = catchAsync(async (req, res) => respond(res, await ProfileService.getMe(req.user.id), 'Your profile'));
const updateMe = catchAsync(async (req, res) =>
  respond(res, await ProfileService.updateMe(req.user.id, req.body), 'Profile updated'));
const updateSettings = catchAsync(async (req, res) =>
  respond(res, await ProfileService.updateSettings(req.user.id, req.body), 'Settings updated'));
const getPublic = catchAsync(async (req, res) =>
  respond(res, await ProfileService.getPublicByHandle(req.user.id, req.params.handle), 'Profile'));
const getInspiration = catchAsync(async (req, res) =>
  respond(res, await ProfileService.getInspiration(req.user.id), 'Inspiration board'));

export const ProfileController = { getMe, updateMe, updateSettings, getPublic, getInspiration };
