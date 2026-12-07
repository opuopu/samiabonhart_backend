import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { UploadService } from './upload.service';

const presign = catchAsync(async (req, res) => {
  const data = await UploadService.createPresignedUpload(req.user.id, req.body);
  respond(res, data, 'Upload URL created', httpStatus.CREATED);
});

export const UploadController = { presign };
