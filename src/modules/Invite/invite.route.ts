import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { InviteController } from './invite.controller';
import { InviteValidation } from './invite.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/me', anyUser, InviteController.mine);
router.post('/redeem', anyUser, validateRequest(InviteValidation.redeem), InviteController.redeem);

export const InviteRoutes = router;
