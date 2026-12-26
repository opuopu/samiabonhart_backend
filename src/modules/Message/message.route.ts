import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { MessageController } from './message.controller';
import { messageAheadSchema, sendMessageSchema, startConversationSchema, translateSchema } from './message.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.post('/ahead', anyUser, validateRequest(messageAheadSchema), MessageController.messageAhead);
router.post('/conversations', anyUser, validateRequest(startConversationSchema), MessageController.startConversation);
router.get('/conversations', anyUser, MessageController.listConversations);
router.get('/conversations/:id', anyUser, MessageController.listConversationMessages);
router.post('/conversations/:id', anyUser, validateRequest(sendMessageSchema), MessageController.sendConversationMessage);
router.post('/conversations/:id/read', anyUser, MessageController.readConversation);
router.post('/:id/translate', anyUser, validateRequest(translateSchema), MessageController.translate);
router.get('/threads', anyUser, MessageController.inbox);
router.get('/threads/:bookingId', anyUser, MessageController.list);
router.post('/threads/:bookingId', anyUser, validateRequest(sendMessageSchema), MessageController.send);
router.post('/threads/:bookingId/read', anyUser, MessageController.read);

export const MessageRoutes = router;
