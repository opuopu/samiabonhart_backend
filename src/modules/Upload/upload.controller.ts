import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { opensByPlainAddress } from './upload.delivery';
import { signedReadUrl, UploadService } from './upload.service';

const presign = catchAsync(async (req, res) => {
  const data = await UploadService.createPresignedUpload(req.user.id, req.body);
  respond(res, data, 'Upload URL created', httpStatus.CREATED);
});

/** Open to anyone with the link: the apps load pictures without a login. Full delivery files are not served here. */
const read = catchAsync(async (req, res) => {
  const key = `users/${req.params.userId}/${req.params.purpose}/${req.params.file}`;
  const url = await signedReadUrl(key);
  if (!url || !(await opensByPlainAddress(key))) {
    res.status(httpStatus.NOT_FOUND).json({ success: false, message: 'File not found' });
    return;
  }
  // Shorter than the signed address, so a cached redirect never points to an expired one.
  res.set('Cache-Control', 'private, max-age=1800').set('Cross-Origin-Resource-Policy', 'cross-origin').redirect(302, url);
});

export const UploadController = { presign, read };
