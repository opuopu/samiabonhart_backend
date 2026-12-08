import express from 'express';
import auth from '../../middlewares/auth';
import { requireCreatorAccessForCreators } from '../../middlewares/requireCreatorAccess';
import { USER_ROLE } from '../User/user.utils';
import { VerificationController } from './verification.controller';

const router = express.Router();
const anyUser = [USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both, USER_ROLE.admin];

router.post('/session', auth(...anyUser), requireCreatorAccessForCreators, VerificationController.startSession);
router.get('/status', auth(...anyUser), VerificationController.getStatus);
// Called by Persona. Signed (Persona-Signature), needs the raw body (see app.ts).
router.post('/webhook', VerificationController.webhook);

export const VerificationRoutes = router;
