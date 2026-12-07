import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import { adminOnly } from './admin.audit';
import { AdminController as C } from './admin.controller';
import * as V from './admin.validation';

const router = express.Router();
router.use(...adminOnly);

router.get('/overview', C.overview);
router.get('/users', C.listUsers);
router.get('/users/:id', C.userDetail);
router.post('/users/:id/strikes', validateRequest(V.strikeSchema), C.addStrike);
router.get('/verifications', C.listVerifications);
router.post('/verifications/:creatorId/decision', validateRequest(V.verificationSchema), C.decideVerification);
router.get('/bookings', C.listBookings);
router.get('/bookings/:id', C.bookingDetail);
router.get('/disputes', C.listDisputes);
router.post('/disputes/:id/resolve', validateRequest(V.disputeSchema), C.resolveDispute);
router.get('/reports', C.listReports);
router.patch('/reports/:id', validateRequest(V.reportUpdateSchema), C.updateReport);
router.get('/strikes', C.listStrikes);
router.get('/meetups', C.listMeetups);
router.patch('/meetups/:id/approval', validateRequest(V.meetupApprovalSchema), C.setMeetupApproval);
router.get('/payouts', C.listPayouts);
router.get('/promo-codes', C.listPromos);
router.post('/promo-codes', validateRequest(V.promoCreateSchema), C.createPromo);
router.patch('/promo-codes/:id', validateRequest(V.promoUpdateSchema), C.updatePromo);
router.delete('/promo-codes/:id', C.deletePromo);
router.get('/business-rules', C.listRules);
router.put('/business-rules/:key', validateRequest(V.ruleSchema), C.setRule);
router.get('/cities', C.listCities);
router.post('/cities', validateRequest(V.cityCreateSchema), C.createCity);
router.patch('/cities/:id', validateRequest(V.cityUpdateSchema), C.updateCity);
router.get('/audit-log', C.listAudit);

export const AdminRoutes = router;
