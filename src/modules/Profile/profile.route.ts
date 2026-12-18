import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { ProfileController } from './profile.controller';
import { ProfileValidation } from './profile.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/me', anyUser, ProfileController.getMe);
router.get('/me/stats', anyUser, ProfileController.getMyStats);
router.patch('/me', anyUser, validateRequest(ProfileValidation.updateMe), ProfileController.updateMe);
router.get('/me/inspiration', anyUser, ProfileController.getInspiration);
router.get('/me/inspiration/items', anyUser, ProfileController.listInspirationItems);
router.post('/me/inspiration', anyUser, validateRequest(ProfileValidation.addInspiration), ProfileController.addInspiration);
router.delete('/me/inspiration/:id', anyUser, ProfileController.removeInspiration);
router.patch('/me/settings', anyUser, validateRequest(ProfileValidation.settings), ProfileController.updateSettings);
router.get('/profiles/:handle', anyUser, ProfileController.getPublic);

export const ProfileRoutes = router;
