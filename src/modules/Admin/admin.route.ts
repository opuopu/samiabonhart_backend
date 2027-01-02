import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import { CmsAdminRoutes } from '../Content/content.route';
import { ModerationAdminRoutes } from '../Moderation/moderation.route';
import { MeetupController } from '../Meetup/meetup.controller';
import { WorkshopController } from '../Workshop/workshop.controller';
import { MetricsController } from '../Metrics/metrics.controller';
import { CreatorAccessAdminRoutes } from '../CreatorAccess/creatorAccess.route';
import { ReferralAdminRoutes } from '../Referral/referral.route';
import { GenreAdminRoutes } from '../Genre/genre.route';
import { SupportAdminRoutes } from '../Support/support.route';
import { AiAdminRoutes } from '../AiTools/aiTools.route';
import { AgencyLeadAdminRoutes } from '../AgencyLead/agencyLead.route';
import { StudioAdminRoutes } from '../Studio/studioAdmin.route';
import {
  adminOnly, refuseStaffTarget, requireAdminForReportAction, requireAdminRole as A, requireOwnerRole, requireTechnicalRead,
} from './admin.audit';
import { AdminAccountRoutes } from './adminAccounts';
import { AdminController as C } from './admin.controller';
import * as V from './admin.validation';

const router = express.Router();
router.use(...adminOnly);

router.get('/me', (_req, res) => res.json({ success: true, message: 'Me', data: { id: res.locals.adminId, role: res.locals.adminRole } }));
router.use('/admins', requireOwnerRole, AdminAccountRoutes);
router.use('/cms', A, CmsAdminRoutes);
router.use('/moderation', ModerationAdminRoutes);
router.use('/', GenreAdminRoutes);
router.use('/', ReferralAdminRoutes); // before /business-rules: it also checks the referral amounts

router.get('/overview', C.overview);
// ADR-0016: product metrics for a period. SUPPORT may read.
router.get('/metrics', MetricsController.metrics);
router.get('/users', C.listUsers);
router.get('/users/:id', C.userDetail);
router.post('/users/:id/strikes', A, refuseStaffTarget, validateRequest(V.strikeSchema), C.addStrike);
router.post('/users/:id/suspend', A, validateRequest(V.suspendSchema), C.suspendUser);
router.post('/users/:id/restore', A, C.restoreUser);
router.post('/users/:id/grant-plus', A, validateRequest(V.grantPlusSchema), C.grantPlus);
router.post('/users/:id/revoke-plus', A, C.revokePlus);
// ADR-0015: creators who left or deleted their account, newest first.
router.get('/creators/left', A, C.listLeftCreators);
router.post('/creators/:id/feature', A, validateRequest(V.featureSchema), C.setFeatured);
router.get('/verifications', A, C.listVerifications);
router.post('/verifications/:creatorId/decision', A, validateRequest(V.verificationSchema), C.decideVerification);
router.get('/bookings', C.listBookings);
router.get('/bookings/:id', C.bookingDetail);
router.post('/bookings/:id/unlock-checkin', A, C.unlockCheckIn);
router.get('/disputes', C.listDisputes);
router.post('/disputes/:id/resolve', A, validateRequest(V.disputeSchema), C.resolveDispute);
router.get('/reports', C.listReports);
// ADR-0023: people who may be taking deals outside Makora. SUPPORT may read, as with reports.
router.get('/off-app-signs', C.listOffAppSigns);
router.patch('/reports/:id', requireAdminForReportAction, validateRequest(V.reportUpdateSchema), C.updateReport);
router.get('/strikes', A, C.listStrikes);
router.post('/strikes/:id/lift', A, validateRequest(V.strikeLiftSchema), C.liftStrike);
router.get('/meetups', A, C.listMeetups);
router.patch('/meetups/:id/approval', A, validateRequest(V.meetupApprovalSchema), C.setMeetupApproval);
router.get('/workshops', A, C.listWorkshops);
// Cancel and refund everyone (COMM-07, COMM-02).
router.post('/meetups/:id/cancel', A, validateRequest(V.eventCancelSchema), MeetupController.adminCancel);
router.post('/workshops/:id/cancel', A, validateRequest(V.eventCancelSchema), WorkshopController.adminCancel);
// ADR-0020: custom offers. SUPPORT may read, as in the moderation queue.
router.get('/offers', C.listOffers);
router.post('/offers/:id/hide', A, validateRequest(V.offerHideSchema), C.hideOffer);
router.post('/offers/:id/unhide', A, C.unhideOffer);
router.delete('/offers/:id', A, C.removeOffer);
router.get('/payouts', A, C.listPayouts);
router.get('/promo-codes', A, C.listPromos);
router.post('/promo-codes', A, validateRequest(V.promoCreateSchema), C.createPromo);
router.patch('/promo-codes/:id', A, validateRequest(V.promoUpdateSchema), C.updatePromo);
router.delete('/promo-codes/:id', A, C.deletePromo);
router.get('/business-rules', requireTechnicalRead, C.listRules);
router.put('/business-rules/:key', A, validateRequest(V.ruleSchema), C.setRule);
router.get('/cities', A, C.listCities);
router.post('/cities', A, validateRequest(V.cityCreateSchema), C.createCity);
router.patch('/cities/:id', A, validateRequest(V.cityUpdateSchema), C.updateCity);
// ADR-0024: who waits for Makora to open near them.
router.post('/cities/:id/notify-waitlist', A, C.notifyWaitlist);
router.get('/signup-area', A, C.signupArea);
router.get('/signup-area/waiting', A, C.listWaiting);
router.get('/signup-area/waiting.csv', A, C.waitingCsv);
router.get('/audit-log', requireTechnicalRead, C.listAudit);
// ADR-0017: support inbox and AI tools (logs and usage are ADMIN only inside).
router.use('/tickets', SupportAdminRoutes);
router.use('/ai', AiAdminRoutes);
// ADR-0026: agency leads and Makora Studio numbers. Owner and Admin only.
router.use('/', AgencyLeadAdminRoutes);
router.use('/studio', A, StudioAdminRoutes);
// Creator access codes and requests (ADR-0012).
router.use('/', CreatorAccessAdminRoutes);

export const AdminRoutes = router;
