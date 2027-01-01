import { NextFunction, Request, Response, Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import httpStatus from 'http-status';
import { pageMeta, parsePage } from '../../lib/pagination';
import { idempotency } from '../../middlewares/idempotency';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import { studioCtx } from './studio.access';
import { answer, canRead, canWrite } from './studio.http';
import { exportEarnings, studioEarnings } from './studioEarnings.service';
import { payInvoice, viewInvoice } from './studioInvoice.public';
import * as S from './studioInvoice.service';
import { InvoiceValidation as V } from './studioInvoice.validation';

const limitBy = (key: (req: Request) => string, windowMs: number, limit: number) => rateLimit({
  windowMs,
  limit,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: key,
  message: { success: false, message: 'Too many tries. Please wait and try again.', code: 'RATE_LIMITED' },
});
const MINUTE = 60_000;
const mailLimit = limitBy((req) => `studio-invoice-mail:${req.user.id}`, 10 * MINUTE, 60);
const fileLimit = limitBy((req) => `studio-invoice-file:${req.user.id}`, MINUTE, 20);

/** Mounted in /studio. */
const router = Router();

router.get('/invoices', ...canRead, catchAsync(async (req, res) => {
  const page = parsePage(req.query);
  const { rows, total, totals } = await S.listInvoices(studioCtx(res).creatorId, V.list.parse(req.query), page);
  res.status(httpStatus.OK).json({ success: true, message: 'Invoices', data: rows, meta: { ...pageMeta(page, total), totals } });
}));
router.post('/invoices', ...canWrite, idempotency, answer('Invoice saved', (creatorId, req) => S.createInvoice(creatorId, V.create.parse(req.body)), httpStatus.CREATED));
router.get('/invoices/:id', ...canRead, answer('Invoice', (creatorId, req) => S.getInvoice(creatorId, req.params.id)));
router.patch('/invoices/:id', ...canWrite, answer('Invoice saved', (creatorId, req) => S.updateInvoice(creatorId, req.params.id, V.update.parse(req.body))));
router.delete('/invoices/:id', ...canWrite, answer('Invoice deleted', (creatorId, req) => S.deleteInvoice(creatorId, req.params.id)));
router.post('/invoices/:id/send', ...canWrite, mailLimit, answer('Invoice sent', (creatorId, req) => S.sendInvoice(creatorId, req.params.id)));
router.post('/invoices/:id/resend', ...canWrite, mailLimit, answer('Invoice sent again', (creatorId, req) => S.resendInvoice(creatorId, req.params.id)));
router.post('/invoices/:id/remind', ...canWrite, mailLimit, answer('Reminder sent', (creatorId, req) => S.remindInvoice(creatorId, req.params.id)));
router.post('/invoices/:id/void', ...canWrite, answer('Invoice cancelled', (creatorId, req) => S.voidInvoice(creatorId, req.params.id)));
router.post('/invoices/:id/duplicate', ...canWrite, idempotency, answer('Invoice copied', (creatorId, req) => S.duplicateInvoice(creatorId, req.params.id), httpStatus.CREATED));
router.post('/invoices/:id/mark-paid', ...canWrite, idempotency, answer('Payment saved', (creatorId, req) => S.markPaid(creatorId, req.params.id, V.markPaid.parse(req.body))));
// Money can always go back, also after the plan ended.
router.post('/invoices/:id/refund', ...canRead, idempotency, answer('Refund sent', (creatorId, req) => S.refundInvoice(creatorId, req.params.id, V.refund.parse(req.body))));
router.get('/invoices/:id/pdf', ...canRead, fileLimit, answer('Invoice PDF', (creatorId, req) => S.invoicePdfLink(creatorId, req.params.id)));

router.get('/earnings', ...canRead, answer('Earnings', (creatorId, req) => studioEarnings(creatorId, V.earnings.parse(req.query))));
router.get('/earnings/export', ...canRead, fileLimit, answer('Earnings file', (creatorId, req) => {
  const { from, to } = V.range.parse(req.query);
  return exportEarnings(creatorId, from, to);
}));

export const StudioInvoiceRoutes = router;

// ----- the client's link, no login -----

const byIp = (name: string) => (req: Request) => `${name}:${ipKeyGenerator(req.ip ?? 'unknown')}`;
const viewLimit = limitBy(byIp('studio-invoice-view'), MINUTE, 60);
const payLimit = limitBy(byIp('studio-invoice-pay'), MINUTE, 10);

const privatePage = (_req: Request, res: Response, next: NextFunction) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  next();
};

/** Mounted at /public/studio/invoice. */
const open = Router();
open.use(privatePage);
open.get('/:token', viewLimit, catchAsync(async (req, res) => respond(res, await viewInvoice(req.params.token), 'Invoice')));
open.post('/:token/pay', payLimit, catchAsync(async (req, res) => respond(res, await payInvoice(req.params.token, V.pay.parse(req.body).part), 'Checkout')));

export const StudioInvoicePublicRoutes = open;
