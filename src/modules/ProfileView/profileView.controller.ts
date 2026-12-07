import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { ProfileViewService } from './profileView.service';

const whoViewed = catchAsync(async (req, res) => {
  const data = await ProfileViewService.whoViewed(req.user.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Profile views retrieved', data });
});

export const ProfileViewController = { whoViewed };
