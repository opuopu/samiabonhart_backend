import { Router } from 'express';
import auth from '../../middlewares/auth';
import { USER_ROLE } from '../User/user.utils';
import { PaymentController as C } from './payment.controller';

const router = Router();
const creator = auth(USER_ROLE.creator, USER_ROLE.both);

router.post('/connect/onboarding', creator, C.onboarding);
router.get('/connect/status', creator, C.status);
// Stripe calls this. No auth: the Stripe-Signature header is checked against the raw body.
router.post('/webhook', C.webhook);

export const PaymentRoutes = router;
