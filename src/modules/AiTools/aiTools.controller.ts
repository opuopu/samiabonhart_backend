import { Response } from 'express';
import httpStatus from 'http-status';
import { pageMeta, parsePage } from '../../lib/pagination';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import sendResponse from '../../utils/sendResponse';
import { AiToolsService as S } from './aiTools.service';

const adminId = (res: Response): string => res.locals.adminId;

export const AiToolsController = {
  ticketDraft: catchAsync(async (req, res) => respond(res, await S.ticketDraft(adminId(res), req.params.id), 'Draft ready')),
  creatorSummary: catchAsync(async (req, res) => respond(res, await S.creatorSummary(adminId(res), req.params.userId), 'Summary ready')),
  disputeSummary: catchAsync(async (req, res) => respond(res, await S.disputeSummary(adminId(res), req.params.bookingId), 'Summary ready')),
  listLogs: catchAsync(async (req, res) => {
    const p = parsePage(req.query);
    const { rows, total } = await S.listLogs(p, req.query);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'AI logs', data: rows, meta: pageMeta(p, total) });
  }),
  logDetail: catchAsync(async (req, res) => respond(res, await S.logDetail(req.params.id), 'AI log')),
  usage: catchAsync(async (_req, res) => respond(res, await S.usage(), 'AI usage')),
};
