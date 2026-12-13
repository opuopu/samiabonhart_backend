import express from 'express';
import rateLimit from 'express-rate-limit';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { LOCKED_TAP_LIMIT } from './analytics.constant';
import { AnalyticsController as C } from './analytics.controller';
import { AnalyticsValidation as V } from './analytics.validation';

const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

const tapLimit = rateLimit({
  ...LOCKED_TAP_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `locked-tap:${req.user.id}`,
  message: { success: false, message: 'Too many requests. Please wait and try again.', code: 'RATE_LIMITED' },
});

const router = express.Router();
router.post('/locked-tap', anyUser, tapLimit, validateRequest(V.lockedTap), C.lockedTap);

export const AnalyticsRoutes = router;
