import { Router } from 'express';
import auth from '../../middlewares/auth';
import requireVerifiedCreator from '../../middlewares/requireVerifiedCreator';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { BookingController as C } from './booking.controller';
import { BookingValidation as V } from './booking.validation';

const router = Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);
const creator = auth(USER_ROLE.creator, USER_ROLE.both);

// Client side (anyone can book; a creator account can book other creators too)
router.post('/', anyUser, validateRequest(V.request), C.request);
router.get('/', anyUser, C.list);
router.get('/:id', anyUser, C.get);
router.get('/:id/payment-secret', anyUser, C.paymentSecret);
router.get('/:id/cancel-quote', anyUser, C.cancelQuote);
router.post('/:id/cancel', anyUser, C.cancel);
router.post('/:id/no-show', anyUser, C.noShow);
router.post('/:id/approve', anyUser, C.approve);
router.post('/:id/report', anyUser, validateRequest(V.report), C.report);

// Creator side
router.post('/:id/accept', creator, requireVerifiedCreator, C.accept);
router.post('/:id/decline', creator, C.decline);
router.post('/:id/creator-cancel', creator, C.creatorCancel);
router.post('/:id/on-the-way', creator, C.onTheWay);
router.post('/:id/check-in', creator, validateRequest(V.checkIn), C.checkIn);
router.post('/:id/deliver', creator, validateRequest(V.deliver), C.deliver);

export const BookingRoutes = router;
