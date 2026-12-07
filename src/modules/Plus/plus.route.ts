import express from 'express';
import auth from '../../middlewares/auth';
import { USER_ROLE } from '../User/user.utils';
import { PlusController } from './plus.controller';

const router = express.Router();
const appUser = [USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both];

// Called by RevenueCat. Authorization header must equal REVENUECAT_WEBHOOK_AUTH.
router.post('/webhook', PlusController.webhook);
router.get('/status', auth(...appUser), PlusController.getStatus);
// Restore purchases: pull the latest state from RevenueCat.
router.post('/sync', auth(...appUser), PlusController.sync);

export const PlusRoutes = router;
