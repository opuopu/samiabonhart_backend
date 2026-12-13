import express, { RequestHandler } from 'express';
import auth from '../../middlewares/auth';
import requireCreatorAccess from '../../middlewares/requireCreatorAccess';
import requireVerifiedCreator from '../../middlewares/requireVerifiedCreator';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { CreatorProfileController } from './creatorProfile.controller';
import { CreatorProfileValidation } from './creatorProfile.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.post('/me', anyUser, requireCreatorAccess, validateRequest(CreatorProfileValidation.create), CreatorProfileController.create);
router.get('/me', anyUser, CreatorProfileController.getOwn);
router.patch('/me', anyUser, requireCreatorAccess, validateRequest(CreatorProfileValidation.update), CreatorProfileController.update);
// ADR-0013: send for review; a declined creator waits CREATOR_REAPPLY_DAYS.
router.post('/me/submit', anyUser, requireCreatorAccess, CreatorProfileController.submit);
router.get('/me/stats', anyUser, CreatorProfileController.stats);
// ADR-0015: leave Makora as a creator. Blocked (409 CREATOR_LEAVE_BLOCKED) while bookings or money are open.
router.get('/me/leave-check', anyUser, CreatorProfileController.leaveCheck);
router.post('/me/leave', anyUser, CreatorProfileController.leave);
// VER-04: only ID-verified creators can go online. Going offline is always allowed.
// ADR-0012: going online also needs creator access.
const accessToGoOnline: RequestHandler = (req, res, next) =>
  req.body?.online === false ? next() : requireCreatorAccess(req, res, next);
const verifiedToGoOnline: RequestHandler = (req, res, next) =>
  req.body?.online === false ? next() : requireVerifiedCreator(req, res, next);
router.patch('/me/online', anyUser, accessToGoOnline, verifiedToGoOnline, validateRequest(CreatorProfileValidation.online), CreatorProfileController.setOnline);

export const CreatorProfileRoutes = router;
