import { Router } from 'express';
import auth from '../../middlewares/auth';
import { idempotency as idem } from '../../middlewares/idempotency';
import requireVerifiedCreator from '../../middlewares/requireVerifiedCreator';
import validateRequest from '../../middlewares/validateRequest';
import { ConfirmPayment } from '../Payment/payment.confirm.route';
import { USER_ROLE } from '../User/user.utils';
import { CallController as Call } from './booking.call';
import { BookingController as C } from './booking.controller';
import { ExtensionController as E, ExtensionValidation as EV } from './booking.extension';
import { RescheduleController as R, RescheduleValidation as RV } from './booking.reschedule';
import { ShareController as Sh } from './booking.share';
import { BookingValidation as V } from './booking.validation';

const router = Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);
const creator = auth(USER_ROLE.creator, USER_ROLE.both);
// SYS-07: money-moving routes replay the saved answer for a repeated Idempotency-Key.

// Client side (anyone can book; a creator account can book other creators too)
router.post('/', anyUser, idem, validateRequest(V.request), C.request);
router.get('/', anyUser, C.list);
// BOOK-12: public, no login. Must sit above '/:id'.
router.get('/shared/:token', Sh.getPublic);
// ADR-0019: how long a creator will have to answer. Must sit above '/:id'.
router.get('/response-window', anyUser, C.responseWindow);
router.get('/:id', anyUser, C.get);
router.get('/:id/payment-secret', anyUser, C.paymentSecret);
// After the payment sheet: the server checks the payment with Stripe, so a late webhook does not matter.
router.post('/:id/confirm-payment', anyUser, ...ConfirmPayment.booking);
router.get('/:id/cancel-quote', anyUser, C.cancelQuote);
router.post('/:id/cancel', anyUser, idem, C.cancel);
router.post('/:id/no-show', anyUser, idem, C.noShow);
router.post('/:id/approve', anyUser, idem, C.approve);
router.post('/:id/report', anyUser, idem, validateRequest(V.report), C.report);
router.post('/:id/request-change', anyUser, idem, validateRequest(V.requestChange), C.requestChange);

// Creator side
router.post('/:id/accept', creator, idem, requireVerifiedCreator, C.accept);
router.post('/:id/decline', creator, idem, C.decline);
router.post('/:id/creator-cancel', creator, idem, validateRequest(V.creatorCancel), C.creatorCancel);
router.post('/:id/on-the-way', creator, C.onTheWay);
router.post('/:id/check-in', creator, validateRequest(V.checkIn), C.checkIn);
router.post('/:id/client-no-show', creator, idem, validateRequest(V.clientNoShow), C.clientNoShow);
router.post('/:id/deliver', creator, validateRequest(V.deliver), C.deliver);
// Delivery due date: the creator asks for more time before it, the client answers.
router.post('/:id/extension', creator, validateRequest(EV.request), E.request);
router.post('/:id/extension/:extId/accept', anyUser, E.accept);
router.post('/:id/extension/:extId/decline', anyUser, E.decline);
// Delivery overdue and nothing delivered: the client gives more time or takes a full refund.
router.post('/:id/give-more-time', anyUser, validateRequest(EV.moreTime), E.moreTime);
router.post('/:id/refund-no-delivery', anyUser, idem, E.refund);

// Either side: reschedule (BOOK-10) and share link (BOOK-12)
router.get('/:id/reschedule', anyUser, R.get);
router.post('/:id/reschedule', anyUser, validateRequest(RV.propose), R.propose);
router.post('/:id/reschedule/accept', anyUser, R.accept);
router.post('/:id/reschedule/decline', anyUser, R.decline);
router.post('/:id/reschedule/withdraw', anyUser, R.withdraw);
router.post('/:id/share', anyUser, Sh.create);
router.delete('/:id/share', anyUser, Sh.revoke);
// Either side: join the video or audio call (ADR-0023). No saved answers here: the token must not be stored.
router.post('/:id/call/join', anyUser, Call.join);

export const BookingRoutes = router;
