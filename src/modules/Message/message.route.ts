import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { MessageController } from './message.controller';
import { sendMessageSchema } from './message.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/threads', anyUser, MessageController.inbox);
router.get('/threads/:bookingId', anyUser, MessageController.list);
router.post('/threads/:bookingId', anyUser, validateRequest(sendMessageSchema), MessageController.send);
router.post('/threads/:bookingId/read', anyUser, MessageController.read);

export const MessageRoutes = router;
