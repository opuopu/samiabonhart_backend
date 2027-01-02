import { NextFunction, Request, Response, Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { answer, answerList, canRead, canWrite } from './studio.http';
import { askForTime, bookingSlots, ignoredRequest, viewBookingPage, viewRequest } from './studioBooking.public';
import * as S from './studioBooking.service';
import { BookingValidation as V } from './studioBooking.validation';

/** Mounted in /studio. */
const router = Router();
router.get('/booking-link', ...canRead, answer('Booking link', (creatorId) => S.bookingLink(creatorId)));
router.patch('/booking-link', ...canWrite, answer('Booking link saved', (creatorId, req) => S.setBookingLink(creatorId, V.link.parse(req.body).on)));
router.get('/requests', ...canRead, answerList('Booking requests', (creatorId, page, req) => S.listRequests(creatorId, V.list.parse(req.query).status, page)));
router.get('/requests/:id', ...canRead, answer('Booking request', (creatorId, req) => S.getRequest(creatorId, req.params.id)));
router.post('/requests/:id/accept', ...canWrite, answer('Request accepted', (creatorId, req) => S.acceptRequest(creatorId, req.params.id)));
// Also after the plan ended: the client must get the deposit back.
router.post('/requests/:id/decline', ...canRead, answer('Request declined', (creatorId, req) => S.declineRequest(creatorId, req.params.id)));
export const StudioBookingRoutes = router;

// ----- the visitor's side, no login -----

const MINUTE = 60_000;
const limitBy = (name: string, windowMs: number, limit: number, key: (req: Request) => string = (req) => ipKeyGenerator(req.ip ?? 'unknown')) => rateLimit({
  windowMs,
  limit,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${name}:${key(req)}`,
  message: { success: false, message: 'Too many tries. Please wait and try again.', code: 'RATE_LIMITED' },
});
const readLimit = limitBy('studio-book-read', MINUTE, 60);
const statusLimit = limitBy('studio-request-read', MINUTE, 60);
// A request keeps a time and sends an email, so one visitor can only make a few.
const askLimits = [
  limitBy('studio-book-ask', 15 * MINUTE, 6),
  limitBy('studio-book-ask-day', 24 * 60 * MINUTE, 20),
  limitBy('studio-book-email', 60 * MINUTE, 6, (req) => String((req.body as { email?: unknown } | undefined)?.email ?? '').trim().toLowerCase().slice(0, 254)),
];

const privatePage = (_req: Request, res: Response, next: NextFunction) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  next();
};

/** Mounted at /public/studio/book. */
const book = Router();
book.use(privatePage);
book.get('/:handle', readLimit, catchAsync(async (req, res) => respond(res, await viewBookingPage(req.params.handle), 'Booking page')));
book.get('/:handle/slots', readLimit, catchAsync(async (req, res) => respond(res, await bookingSlots(req.params.handle, V.slots.parse(req.query)), 'Free times')));
book.post('/:handle', ...askLimits, catchAsync(async (req, res) => {
  const robot = !!(req.body as { website?: unknown } | undefined)?.website;
  respond(res, robot ? ignoredRequest() : await askForTime(req.params.handle, V.book.parse(req.body)), 'Request sent');
}));
export const StudioBookPublicRoutes = book;

/** Mounted at /public/studio/request. */
const request = Router();
request.use(privatePage);
request.get('/:token', statusLimit, catchAsync(async (req, res) => respond(res, await viewRequest(req.params.token), 'Booking request')));
export const StudioRequestPublicRoutes = request;
