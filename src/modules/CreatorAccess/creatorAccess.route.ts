import express from 'express';
import rateLimit from 'express-rate-limit';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { requireAdminRole as A } from '../Admin/admin.audit';
import { USER_ROLE } from '../User/user.utils';
import { REDEEM_LIMIT } from './creatorAccess.constant';
import { CreatorAccessController as C } from './creatorAccess.controller';
import { CreatorAccessValidation as V } from './creatorAccess.validation';

const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

// Per user, so codes cannot be guessed by brute force.
const redeemLimit = rateLimit({
  ...REDEEM_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `creator-redeem:${req.user.id}`,
  message: { success: false, message: 'Too many tries. Please wait and try again.', code: 'RATE_LIMITED' },
});

const router = express.Router();
router.get('/status', anyUser, C.status);
router.post('/redeem', anyUser, redeemLimit, validateRequest(V.redeem), C.redeem);
router.post('/requests', anyUser, validateRequest(V.createRequest), C.createRequest);
export const CreatorAccessRoutes = router;

/** Mounted under /admin (after adminOnly). ADMIN writes, SUPPORT reads. */
const admin = express.Router();
admin.get('/creator-codes', C.listCodes);
admin.post('/creator-codes', A, validateRequest(V.createCode), C.createCode);
admin.patch('/creator-codes/:id', A, validateRequest(V.updateCode), C.updateCode);
admin.get('/creator-codes/:id/redemptions', C.listRedemptions);
admin.get('/creator-access-requests', C.listRequests);
admin.post('/creator-access-requests/:id/approve', A, C.approve);
admin.post('/creator-access-requests/:id/decline', A, validateRequest(V.decline), C.decline);
export const CreatorAccessAdminRoutes = admin;
