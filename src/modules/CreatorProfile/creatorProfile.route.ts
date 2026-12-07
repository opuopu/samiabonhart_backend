import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { CreatorProfileController } from './creatorProfile.controller';
import { CreatorProfileValidation } from './creatorProfile.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.post('/me', anyUser, validateRequest(CreatorProfileValidation.create), CreatorProfileController.create);
router.get('/me', anyUser, CreatorProfileController.getOwn);
router.patch('/me', anyUser, validateRequest(CreatorProfileValidation.update), CreatorProfileController.update);
router.patch('/me/online', anyUser, validateRequest(CreatorProfileValidation.online), CreatorProfileController.setOnline);

export const CreatorProfileRoutes = router;
