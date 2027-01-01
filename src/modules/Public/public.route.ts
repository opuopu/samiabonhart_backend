import express from 'express';
import { studioStatus } from '../Studio/studio.settings.route';
import { StudioBookPublicRoutes, StudioRequestPublicRoutes } from '../Studio/studioBooking.route';
import { StudioContractPublicRoutes } from '../Studio/studioContract.route';
import { StudioInvoicePublicRoutes } from '../Studio/studioInvoice.route';
import { PublicController } from './public.controller';

// No auth: these feed the public web pages. Data is limited in the service.
const router = express.Router();

router.get('/sitemap', PublicController.sitemap);
router.get('/creators/:handle', PublicController.creator);
router.get('/cities', PublicController.cities);
router.get('/cities/:slug', PublicController.city);
router.get('/studio/status', studioStatus); // is Studio switched on
router.use('/studio/contract', StudioContractPublicRoutes); // the client's sign link (ADR-0026)
router.use('/studio/invoice', StudioInvoicePublicRoutes); // the client's pay link
router.use('/studio/book', StudioBookPublicRoutes); // the creator's booking page
router.use('/studio/request', StudioRequestPublicRoutes); // what became of a request

export const PublicRoutes = router;
