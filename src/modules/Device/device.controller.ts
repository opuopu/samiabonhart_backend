import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { DeviceService } from './device.service';

const register = catchAsync(async (req, res) => {
  respond(res, await DeviceService.register(req.user.id, req.body), 'Device saved', httpStatus.CREATED);
});

const remove = catchAsync(async (req, res) => {
  respond(res, await DeviceService.remove(req.user.id, req.body.pushToken), 'Device removed');
});

export const DeviceController = { register, remove };
