import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { signedReadUrl, UploadService } from './upload.service';

const presign = catchAsync(async (req, res) => {
  const data = await UploadService.createPresignedUpload(req.user.id, req.body);
  respond(res, data, 'Upload URL created', httpStatus.CREATED);
});

/** File names are random and only shown to people allowed to see them, so the link itself is the key. */
const read = catchAsync(async (req, res) => {
  const url = await signedReadUrl(`users/${req.params.userId}/${req.params.purpose}/${req.params.file}`);
  if (!url) {
    res.status(httpStatus.NOT_FOUND).json({ success: false, message: 'File not found' });
    return;
  }
  // Shorter than the signed address, so a cached redirect never points to an expired one.
  res.set('Cache-Control', 'private, max-age=1800').set('Cross-Origin-Resource-Policy', 'cross-origin').redirect(302, url);
});

export const UploadController = { presign, read };
