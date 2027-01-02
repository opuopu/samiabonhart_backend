import express from 'express';
import rateLimit from 'express-rate-limit';
import httpStatus from 'http-status';
import auth from '../../middlewares/auth';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { USER_ROLE } from '../User/user.utils';
import { getDataExport, requestDataExport } from './dataExport.service';

const limit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 200, // the app asks again while the copy is being made
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
});

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.post('/', limit, anyUser, catchAsync(async (req, res) => {
  respond(res, await requestDataExport(req.user.id), 'We are preparing your data', httpStatus.ACCEPTED);
}));
router.get('/', limit, anyUser, catchAsync(async (req, res) => {
  // The answer holds a link to everything we know about this person.
  res.set('Cache-Control', 'no-store');
  respond(res, await getDataExport(req.user.id), 'Your data copy');
}));

/** Mounted at /users/me/export. */
export const DataExportRoutes = router;
