import express from 'express';
import auth from '../../middlewares/auth';
import { USER_ROLE } from '../User/user.utils';
import { StrikeController } from './strike.controller';

const router = express.Router();
router.get('/mine', auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both), StrikeController.mine);
router.get('/summary', auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both), StrikeController.summary);
export const StrikeRoutes = router;
