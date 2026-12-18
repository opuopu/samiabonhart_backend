import { Router } from 'express';
import httpStatus from 'http-status';
import { upgradeGuard } from '../../lib/upgrade';
import auth from '../../middlewares/auth';
import { idempotency } from '../../middlewares/idempotency';
import validateRequest from '../../middlewares/validateRequest';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { ConfirmPayment } from '../Payment/payment.confirm.route';
import { USER_ROLE } from '../User/user.utils';
import { acceptChatOffer } from './chatOffer.accept';
import { cancelChatOffer, declineChatOffer, listChatOffers, sendChatOffer } from './chatOffer.service';
import { ChatOfferValidation as V, chatRefQuery } from './chatOffer.validation';

// ADR-0020. The service checks the side: the chat's creator sends and cancels, its client accepts and declines.
const router = Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/', anyUser, catchAsync(async (req, res) => {
  respond(res, await listChatOffers(req.user.id, chatRefQuery.parse(req.query)), 'Offers in this chat');
}));
router.post('/', anyUser, idempotency, validateRequest(V.send), upgradeGuard(async (req, res) => {
  respond(res, await sendChatOffer(req.user.id, req.body), 'Offer sent', httpStatus.CREATED);
}));
router.post('/:id/accept', anyUser, idempotency, validateRequest(V.accept), upgradeGuard(async (req, res) => {
  respond(res, await acceptChatOffer(req.user.id, req.params.id, req.body), 'Offer accepted');
}));
router.post('/:id/confirm-payment', anyUser, ...ConfirmPayment.chatOffer);
router.post('/:id/decline', anyUser, idempotency, catchAsync(async (req, res) => {
  respond(res, await declineChatOffer(req.user.id, req.params.id), 'Offer declined');
}));
router.post('/:id/cancel', anyUser, idempotency, catchAsync(async (req, res) => {
  respond(res, await cancelChatOffer(req.user.id, req.params.id), 'Offer cancelled');
}));

export const ChatOfferRoutes = router;
