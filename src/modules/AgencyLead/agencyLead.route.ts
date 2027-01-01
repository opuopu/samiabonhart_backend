import express, { Request, Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import httpStatus from 'http-status';
import { pageMeta, parsePage, str } from '../../lib/pagination';
import { optionalAuth } from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import sendResponse from '../../utils/sendResponse';
import { requireAdminRole as A } from '../Admin/admin.audit';
import { requireStudioOn } from '../Studio/studio.access';
import { createLead, leadsCsv, listLeads, setLeadStatus } from './agencyLead.service';
import { AgencyLeadValidation as V } from './agencyLead.validation';

const leadLimit = rateLimit({
  windowMs: 60 * 60_000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `agency-lead:${ipKeyGenerator(req.ip ?? 'unknown')}`,
  message: { success: false, message: 'Too many tries. Please wait and try again.', code: 'RATE_LIMITED' },
});

/** /agency. Works with and without login, while Studio is switched on. */
const router = express.Router();
router.post('/leads', leadLimit, requireStudioOn, optionalAuth, validateRequest(V.create), catchAsync(async (req, res) => {
  await createLead(req.body, (req.user as { id: string } | undefined)?.id);
  respond(res, { received: true }, 'Thank you. We will answer you by email.', httpStatus.CREATED);
}));
export const AgencyLeadRoutes = router;

const filterOf = (req: Request) => ({ q: str(req.query.q), status: str(req.query.status) });
const adminId = (res: Response): string => res.locals.adminId;

/** Mounted under /admin (after adminOnly). Owner and Admin only. */
const admin = express.Router();
admin.get('/agency-leads', A, catchAsync(async (req, res) => {
  const page = parsePage(req.query);
  const { rows, total } = await listLeads(page, filterOf(req));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Agency leads', data: rows, meta: pageMeta(page, total) });
}));
admin.get('/agency-leads.csv', A, catchAsync(async (req, res) => {
  const csv = await leadsCsv(adminId(res), filterOf(req));
  res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="agency-leads.csv"' });
  res.status(httpStatus.OK).send(csv);
}));
admin.patch('/agency-leads/:id', A, validateRequest(V.status), catchAsync(async (req, res) =>
  respond(res, await setLeadStatus(adminId(res), req.params.id, req.body.status), 'Lead saved')));
export const AgencyLeadAdminRoutes = admin;
