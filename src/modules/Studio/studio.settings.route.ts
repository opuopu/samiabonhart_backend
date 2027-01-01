import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { answer, anyUser, canRead, canWrite } from './studio.http';
import { studioOn } from './studio.access';
import { StudioSettingsService as S } from './studio.settings.service';
import { studioSummary } from './studio.summary.service';
import { StudioValidation as V } from './studio.validation';

const router = Router();

router.get('/access', ...anyUser, catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Studio access', data: await S.access(req.user.id) });
}));
router.get('/summary', ...canRead, answer('Studio summary', (creatorId) => studioSummary(creatorId)));
router.get('/settings', ...canRead, answer('Studio settings', (creatorId) => S.get(creatorId)));
router.patch('/settings', ...canWrite, answer('Settings saved', (creatorId, req) => S.update(creatorId, V.settings.parse(req.body))));

export const StudioSettingsRoutes = router;

/** GET /public/studio/status, no login: the website shows its Studio parts only when this says so. */
export const studioStatus = catchAsync(async (_req: Request, res: Response) => {
  const enabled = await studioOn();
  res.set('Cache-Control', 'public, max-age=60');
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Studio status', data: { enabled } });
});
