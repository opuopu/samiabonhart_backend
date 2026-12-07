import express from 'express';
import { PlacesController } from './places.controller';

const router = express.Router();

// Open to sign-up (location step), so no auth. Rate limiting is on the app level.
router.get('/autocomplete', PlacesController.autocomplete);
router.get('/details', PlacesController.details);

export const PlacesRoutes = router;
