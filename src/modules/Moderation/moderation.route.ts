import express, { Response } from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import { pageMeta, parsePage } from '../../lib/pagination';
import validateRequest from '../../middlewares/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { mayDecideDisputes, requireAdminRole } from '../Admin/admin.audit';
import { ModerationAdminService } from './moderation.service';

// Mounted under /admin/moderation by the Admin router, which already checks the admin session.
// SUPPORT may view the queue; only ADMIN may approve, dismiss an AI flag or remove.
// ?source=AI|UPLOAD and ?aiStatus=OPEN|DISMISSED|ACTIONED filter the list.
const adminId = (res: Response): string => res.locals.adminId;
const removeSchema = z.object({ body: z.object({ reason: z.string().max(500).optional() }).optional() });

const list = catchAsync(async (req, res) => {
  const p = parsePage(req.query);
  const { rows, total } = await ModerationAdminService.list(p, req.query, mayDecideDisputes(res));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Moderation queue', data: rows, meta: pageMeta(p, total) });
});
const approve = catchAsync(async (req, res) => {
  const data = await ModerationAdminService.approve(adminId(res), req.params.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Approved', data });
});
const dismiss = catchAsync(async (req, res) => {
  const data = await ModerationAdminService.dismiss(adminId(res), req.params.id);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Dismissed', data });
});
const remove = catchAsync(async (req, res) => {
  const data = await ModerationAdminService.remove(adminId(res), req.params.id, req.body?.reason);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Removed', data });
});

const router = express.Router();
router.get('/', list);
router.post('/:id/approve', requireAdminRole, approve);
router.post('/:id/dismiss', requireAdminRole, dismiss);
router.post('/:id/remove', requireAdminRole, validateRequest(removeSchema), remove);
export const ModerationAdminRoutes = router;
