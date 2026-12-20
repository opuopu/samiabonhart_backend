import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import auth, { optionalAuth } from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { requireAdminRole as A } from '../Admin/admin.audit';
import { USER_ROLE } from '../User/user.utils';
import { CHECK_LIMIT, REDEEM_LIMIT } from './creatorAccess.constant';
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

// Per IP: these routes work before sign-up (ADR-0013).
const ipLimit = (name: string, opts: { windowMs: number; limit: number }) => rateLimit({
  ...opts,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${name}:${ipKeyGenerator(req.ip ?? 'unknown')}`,
  message: { success: false, message: 'Too many tries. Please wait and try again.', code: 'RATE_LIMITED' },
});
const checkLimit = ipLimit('creator-check', CHECK_LIMIT);
const requestLimit = ipLimit('creator-request', CHECK_LIMIT);

const router = express.Router();
router.post('/check', checkLimit, validateRequest(V.check), C.check);
router.get('/status', anyUser, C.status);
router.post('/redeem', anyUser, redeemLimit, validateRequest(V.redeem), C.redeem);
router.post('/requests', requestLimit, optionalAuth, validateRequest(V.createRequest), C.createRequest);
export const CreatorAccessRoutes = router;

/** Mounted under /admin (after adminOnly). ADMIN writes, SUPPORT reads. */
const admin = express.Router();
admin.get('/creator-codes', C.listCodes);
admin.post('/creator-codes', A, validateRequest(V.createCode), C.createCode);
admin.post('/creator-codes/bulk', A, validateRequest(V.bulkCodes), C.bulkCodes);
admin.post('/creator-codes/:id/send', A, validateRequest(V.sendCode), C.sendCode);
admin.patch('/creator-codes/:id', A, validateRequest(V.updateCode), C.updateCode);
admin.get('/creator-codes/:id/redemptions', C.listRedemptions);
admin.get('/creator-access-requests', C.listRequests);
admin.post('/creator-access-requests/:id/approve', A, C.approve);
admin.post('/creator-access-requests/:id/decline', A, validateRequest(V.decline), C.decline);
export const CreatorAccessAdminRoutes = admin;
