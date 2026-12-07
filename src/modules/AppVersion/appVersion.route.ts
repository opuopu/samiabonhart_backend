import express from 'express';
import { AppVersionController } from './appVersion.controller';

const router = express.Router();

// Public: the app checks this before sign-in.
router.get('/version', AppVersionController.getVersion);

export const AppVersionRoutes = router;
