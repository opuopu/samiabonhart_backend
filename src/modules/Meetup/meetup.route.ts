import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { ConfirmPayment } from '../Payment/payment.confirm.route';
import { USER_ROLE } from '../User/user.utils';
import { MeetupChatController } from '../MeetupChat/meetupChat.controller';
import { MeetupChatValidation } from '../MeetupChat/meetupChat.validation';
import { MeetupController } from './meetup.controller';
import { MeetupValidation } from './meetup.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/', anyUser, MeetupController.list);
router.post('/', anyUser, validateRequest(MeetupValidation.create), MeetupController.create);
router.get('/mine', anyUser, MeetupController.mine);
router.get('/joined', anyUser, MeetupController.joined);
router.get('/:id', anyUser, MeetupController.get);
router.patch('/:id', anyUser, validateRequest(MeetupValidation.update), MeetupController.update);
router.delete('/:id', anyUser, MeetupController.cancel);
router.put('/:id/rsvp', anyUser, MeetupController.join);
router.delete('/:id/rsvp', anyUser, MeetupController.leave);
router.post('/:id/confirm-payment', anyUser, ...ConfirmPayment.meetup);
router.get('/:id/chat', anyUser, MeetupChatController.list);
router.post('/:id/chat', anyUser, validateRequest(MeetupChatValidation.send), MeetupChatController.send);

export const MeetupRoutes = router;
