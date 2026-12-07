import express from 'express';
import auth from '../../middlewares/auth';
import { USER_ROLE } from '../User/user.utils';
import { WorkshopController } from './workshop.controller';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/', anyUser, WorkshopController.list);
router.get('/:id', anyUser, WorkshopController.get);

export const WorkshopRoutes = router;
