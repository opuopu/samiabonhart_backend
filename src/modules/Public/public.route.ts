import express from 'express';
import { PublicController } from './public.controller';

// No auth: these feed the public web pages. Data is limited in the service.
const router = express.Router();

router.get('/sitemap', PublicController.sitemap);
router.get('/creators/:handle', PublicController.creator);
router.get('/cities', PublicController.cities);
router.get('/cities/:slug', PublicController.city);

export const PublicRoutes = router;
