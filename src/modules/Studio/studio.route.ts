import { Router } from 'express';
import { StudioBookingRoutes } from './studioBooking.route';
import { StudioCalendarRoutes } from './studio.calendar.route';
import { StudioClientRoutes } from './studio.clients.route';
import { StudioFileRoutes } from './studio.files.route';
import { StudioContractRoutes } from './studioContract.route';
import { StudioInvoiceRoutes } from './studioInvoice.route';
import { StudioProjectRoutes } from './studio.projects.route';
import { StudioServiceRoutes } from './studio.services.route';
import { StudioSettingsRoutes } from './studio.settings.route';

/** /studio (ADR-0026). Each area is its own router and brings its own auth and Studio checks. */
const router = Router();

router.use(StudioSettingsRoutes); // access, summary, settings
router.use(StudioClientRoutes);
router.use(StudioProjectRoutes);
router.use(StudioCalendarRoutes); // calendar, events
router.use(StudioServiceRoutes);
router.use(StudioFileRoutes);
router.use(StudioContractRoutes);
router.use(StudioInvoiceRoutes); // invoices, earnings
router.use(StudioBookingRoutes); // booking link, requests

export const StudioRoutes = router;
