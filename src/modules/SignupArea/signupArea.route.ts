import express from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { WAITLIST_LIMIT } from './signupArea.constant';
import { listMarkets } from './market.service';
import { checkPoint, joinWaitlist } from './signupArea.service';

const joinSchema = z.object({ body: z.object({ place: z.string().trim().max(80).optional(), consent: z.boolean().optional() }).default({}) });

const checkSchema = z.object({ body: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }) });

// Per user, counted for each endpoint on its own.
const limitFor = (name: string) => rateLimit({
  ...WAITLIST_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${name}:${req.user.id}`,
  message: { success: false, message: 'Too many tries. Please wait and try again.', code: 'RATE_LIMITED' },
});

const router = express.Router();
// Public: shown before login. City centres only, nothing about people.
router.get('/markets', catchAsync(async (_req, res) => respond(res, await listMarkets(), 'Markets')));
router.post('/waitlist', auth(), limitFor('signup-waitlist'), validateRequest(joinSchema),
  catchAsync(async (req, res) => respond(res, await joinWaitlist(req.user.id, req.body.place, req.body.consent), 'Sign-up area')));
router.post('/check', auth(), limitFor('signup-check'), validateRequest(checkSchema),
  catchAsync(async (req, res) => respond(res, await checkPoint(req.user.id, { lat: req.body.lat, lng: req.body.lng }), 'Sign-up area')));
export const SignupAreaRoutes = router;
