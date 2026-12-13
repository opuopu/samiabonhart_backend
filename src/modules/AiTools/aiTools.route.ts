import express from 'express';
import { requireAdminRole as A } from '../Admin/admin.audit';
import { AiToolsController as C } from './aiTools.controller';

/** Mounted at /admin/ai behind adminOnly. Drafts and summaries: ADMIN and SUPPORT. Logs and usage: ADMIN only. */
const router = express.Router();

router.post('/tickets/:id/draft', C.ticketDraft);
router.post('/creators/:userId/summary', C.creatorSummary);
router.post('/disputes/:bookingId/summary', C.disputeSummary);
router.get('/logs', A, C.listLogs);
router.get('/logs/:id', A, C.logDetail);
router.get('/usage', A, C.usage);

export const AiAdminRoutes = router;
