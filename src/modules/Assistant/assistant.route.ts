import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { AssistantController as C } from './assistant.controller';
import { handoffSchema, sendSchema } from './assistant.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/status', anyUser, C.status);
router.post('/messages', anyUser, validateRequest(sendSchema), C.send);
router.get('/conversations/:id', anyUser, C.conversation);
router.post('/handoff', anyUser, validateRequest(handoffSchema), C.handoff);

export const AssistantRoutes = router;
