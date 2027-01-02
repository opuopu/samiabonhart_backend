import express, { NextFunction, Request, Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import httpStatus from 'http-status';
import config from '../../config';
import { str } from '../../lib/pagination';
import { idempotency } from '../../middlewares/idempotency';
import validateRequest from '../../middlewares/validateRequest';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { answer, answerList, canRead, canWrite } from './studio.http';
import { StudioContractService as S } from './studioContract.service';
import { StudioContractSign } from './studioContract.sign';
import { listTemplates } from './studioContract.templates';
import { StudioContractValidation as V } from './studioContract.validation';

/** req.ip follows the app's "trust proxy" setting. */
const signerOf = (req: Request) => ({ ip: (req.ip ?? '').slice(0, 64), device: (req.get('user-agent') ?? '').slice(0, 400) });

/** Mounted in /studio. */
const router = express.Router();
router.get('/contract-templates', canRead, answer('Contract templates', async () => listTemplates()));
router.get('/contracts', canRead, answerList('Contracts', (creatorId, page, req) =>
  S.list(creatorId, page, { status: str(req.query.status), clientId: str(req.query.clientId) })));
router.post('/contracts', canWrite, idempotency, validateRequest(V.create), answer('Contract saved', (creatorId, req) => S.create(creatorId, req.body), httpStatus.CREATED));
router.get('/contracts/:id', canRead, answer('Contract', (creatorId, req) => S.get(creatorId, req.params.id)));
router.patch('/contracts/:id', canWrite, validateRequest(V.update), answer('Contract saved', (creatorId, req) => S.update(creatorId, req.params.id, req.body)));
router.delete('/contracts/:id', canWrite, answer('Contract deleted', (creatorId, req) => S.remove(creatorId, req.params.id)));
router.post('/contracts/:id/send', canWrite, validateRequest(V.send), answer('Contract sent', (creatorId, req) => S.send(creatorId, req.params.id, req.body, signerOf(req))));
router.post('/contracts/:id/resend', canWrite, answer('Contract sent again', (creatorId, req) => S.resend(creatorId, req.params.id)));
router.post('/contracts/:id/duplicate', canWrite, idempotency, answer('Contract copied', (creatorId, req) => S.duplicate(creatorId, req.params.id), httpStatus.CREATED));
router.post('/contracts/:id/void', canWrite, answer('Contract cancelled', (creatorId, req) => S.void(creatorId, req.params.id)));
router.get('/contracts/:id/pdf', canRead, answer('Contract PDF', (creatorId, req) => S.pdf(creatorId, req.params.id)));
export const StudioContractRoutes = router;

// ----- the client's link, no login -----

const perIp = (name: string, windowMs: number, limit: number) => rateLimit({
  windowMs,
  limit,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${name}:${ipKeyGenerator(req.ip ?? 'unknown')}`,
  message: { success: false, message: 'Too many tries. Please wait and try again.', code: 'RATE_LIMITED' },
});
const MINUTE = 60_000;
const readLimit = perIp('studio-contract-read', MINUTE, 60);
const pdfLimit = perIp('studio-contract-pdf', MINUTE, 20);
const decideLimit = perIp('studio-contract-decide', 15 * MINUTE, 20);

const privatePage = (_req: Request, res: Response, next: NextFunction) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  next();
};

/** Mounted at /public/studio/contract. */
const open = express.Router();
open.use(privatePage);
open.get('/:token', readLimit, catchAsync(async (req, res) => respond(res, await StudioContractSign.open(req.params.token), 'Contract')));
open.get('/:token/pdf', pdfLimit, catchAsync(async (req, res) => {
  const bytes = await StudioContractSign.file(req.params.token);
  // The sign page shows the file in a frame.
  res.removeHeader('X-Frame-Options');
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': 'inline; filename="contract.pdf"',
    'Content-Security-Policy': `frame-ancestors ${config.site_url}`,
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  res.status(httpStatus.OK).send(bytes);
}));
open.post('/:token/sign', decideLimit, validateRequest(V.sign), catchAsync(async (req, res) =>
  respond(res, await StudioContractSign.sign(req.params.token, req.body, signerOf(req)), 'Contract signed')));
open.post('/:token/decline', decideLimit, catchAsync(async (req, res) =>
  respond(res, await StudioContractSign.decline(req.params.token, signerOf(req)), 'Contract declined')));
export const StudioContractPublicRoutes = open;
