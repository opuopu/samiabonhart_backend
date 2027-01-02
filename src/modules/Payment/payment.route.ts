import { Router } from 'express';
import auth from '../../middlewares/auth';
import { idempotency } from '../../middlewares/idempotency';
import requireCreatorAccess from '../../middlewares/requireCreatorAccess';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { ConfirmPayment } from './payment.confirm.route';
import { PaymentController as C } from './payment.controller';
import { PaymentReturnRoutes } from './payment.return';
import { startTipSchema, tipSchema } from './payment.validation';

const router = Router();
// Pages Stripe sends the creator to after payout setup. No auth: they open in a browser.
router.use(PaymentReturnRoutes);
const creator = auth(USER_ROLE.creator, USER_ROLE.both);
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.post('/connect/onboarding', creator, requireCreatorAccess, idempotency, C.onboarding);
router.get('/connect/status', creator, C.status);
// PAY-08 receipts (client and creator), built from the ledger.
router.get('/receipts', anyUser, C.receipts);
// Paid meetup and workshop seats, for the payer.
router.get('/receipts/seats', anyUser, C.seatReceipts);
router.get('/receipts/seats/:id', anyUser, C.seatReceipt);
router.get('/receipts/:id', anyUser, C.receipt);
// CRTR-08 earnings by week and payout history.
router.get('/earnings', creator, C.earnings);
router.get('/payouts', creator, C.payouts);
// PAY-07 pay the tip set on the client's review, or add or change it (tipCents) while it is not paid.
router.post('/tips', anyUser, idempotency, validateRequest(startTipSchema), C.tip);
router.post('/tips/confirm', anyUser, validateRequest(tipSchema), ...ConfirmPayment.tip);
// T-060 saved cards (the payment sheet saves them; here the client lists and removes them).
router.get('/methods', anyUser, C.methods);
// Brand and last 4 of the default card, for Review and pay and the You screen.
router.get('/methods/default', anyUser, C.defaultMethod);
router.delete('/methods/:id', anyUser, C.removeMethod);
// Stripe calls this. No auth: the Stripe-Signature header is checked against the raw body.
router.post('/webhook', C.webhook);

export const PaymentRoutes = router;
