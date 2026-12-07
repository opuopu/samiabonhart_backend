import express from 'express';
import auth from '../../middlewares/auth';
import { USER_ROLE } from '../User/user.utils';
import { NotificationController as C } from './notification.controller';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/', anyUser, C.list);
router.post('/read-all', anyUser, C.readAll);
router.get('/prefs', anyUser, C.getPrefs);
router.patch('/prefs', anyUser, C.setPrefs);
router.post('/:id/read', anyUser, C.read);

export const NotificationRoutes = router;
