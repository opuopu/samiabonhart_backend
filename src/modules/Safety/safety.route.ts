import express from 'express';
import auth from '../../middlewares/auth';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { USER_ROLE } from '../User/user.utils';
import { emergencyNumber } from './safety.service';

const emergency = catchAsync(async (req, res) => {
  const city = typeof req.query.city === 'string' ? req.query.city.slice(0, 100) : undefined;
  respond(res, await emergencyNumber(req.user.id, city), 'Emergency number');
});

const router = express.Router();
router.get('/emergency', auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both), emergency);
export const SafetyRoutes = router;
