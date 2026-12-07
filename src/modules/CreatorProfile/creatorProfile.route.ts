import express, { RequestHandler } from 'express';
import auth from '../../middlewares/auth';
import requireVerifiedCreator from '../../middlewares/requireVerifiedCreator';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { CreatorProfileController } from './creatorProfile.controller';
import { CreatorProfileValidation } from './creatorProfile.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.post('/me', anyUser, validateRequest(CreatorProfileValidation.create), CreatorProfileController.create);
router.get('/me', anyUser, CreatorProfileController.getOwn);
router.patch('/me', anyUser, validateRequest(CreatorProfileValidation.update), CreatorProfileController.update);
router.get('/me/stats', anyUser, CreatorProfileController.stats);
// VER-04: only ID-verified creators can go online. Going offline is always allowed.
const verifiedToGoOnline: RequestHandler = (req, res, next) =>
  req.body?.online === false ? next() : requireVerifiedCreator(req, res, next);
router.patch('/me/online', anyUser, verifiedToGoOnline, validateRequest(CreatorProfileValidation.online), CreatorProfileController.setOnline);

export const CreatorProfileRoutes = router;
