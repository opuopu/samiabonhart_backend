import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { SupportController as C } from './support.controller';
import * as V from './support.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/tickets', anyUser, C.listMine);
router.post('/tickets', anyUser, validateRequest(V.createTicketSchema), C.create);
router.get('/tickets/:id', anyUser, C.getMine);
router.post('/tickets/:id/messages', anyUser, validateRequest(V.ticketMessageSchema), C.addMessage);

export const SupportRoutes = router;

/** Mounted at /admin/tickets behind adminOnly. ADMIN and SUPPORT. */
const admin = express.Router();
admin.get('/', C.adminList);
admin.get('/:id', C.adminDetail);
admin.post('/:id/reply', validateRequest(V.ticketReplySchema), C.adminReply);
admin.patch('/:id', validateRequest(V.ticketStatusSchema), C.adminSetStatus);

export const SupportAdminRoutes = admin;
