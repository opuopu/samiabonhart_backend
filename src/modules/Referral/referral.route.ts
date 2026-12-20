import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { requireAdminRole as A } from '../Admin/admin.audit';
import { USER_ROLE } from '../User/user.utils';
import { CHECK_LIMIT, REDEEM_LIMIT } from './referral.constant';
import { checkReferralRule, ReferralController as C } from './referral.controller';
import { ReferralValidation as V } from './referral.validation';

const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);
const tooMany = { success: false, message: 'Too many tries. Please wait and try again.', code: 'RATE_LIMITED' };

// Per IP: checking works before sign-up.
const checkLimit = rateLimit({
  ...CHECK_LIMIT, standardHeaders: true, legacyHeaders: false, message: tooMany,
  keyGenerator: (req) => `referral-check:${ipKeyGenerator(req.ip ?? 'unknown')}`,
});
const redeemLimit = rateLimit({
  ...REDEEM_LIMIT, standardHeaders: true, legacyHeaders: false, message: tooMany,
  keyGenerator: (req) => `referral-redeem:${req.user.id}`,
});

const router = express.Router();
router.get('/mine', anyUser, C.mine);
router.get('/check', checkLimit, C.check);
router.get('/quote', anyUser, C.quote);
router.post('/redeem', anyUser, redeemLimit, validateRequest(V.redeem), C.redeem);
export const ReferralRoutes = router;

/** Mounted under /admin (after adminOnly), before the business rule routes. */
const admin = express.Router();
admin.put('/business-rules/:key', A, checkReferralRule);
admin.get('/referrals', C.list);
admin.patch('/referrals/:id', A, validateRequest(V.setActive), C.setActive);
export const ReferralAdminRoutes = admin;
