import express from 'express';
import rateLimit from 'express-rate-limit';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { ReportController } from './report.controller';
import { createReportSchema } from './report.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

/** Per account: enough for someone in trouble, too few to flood the team or one person. */
const reportLimit = rateLimit({
  windowMs: 60 * 60_000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `report:${req.user.id}`,
  message: { success: false, message: 'Too many reports. Please wait an hour, or contact Makora support.', code: 'RATE_LIMITED' },
});

router.get('/reasons', anyUser, ReportController.reasons);
router.post('/', anyUser, reportLimit, validateRequest(createReportSchema), ReportController.create);

export const ReportRoutes = router;
