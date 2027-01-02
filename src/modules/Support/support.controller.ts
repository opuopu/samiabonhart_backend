import { Response } from 'express';
import httpStatus from 'http-status';
import { pageMeta, parsePage, str } from '../../lib/pagination';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import sendResponse from '../../utils/sendResponse';
import { SupportService, TicketStatus } from './support.service';

const adminId = (res: Response): string => res.locals.adminId;

export const SupportController = {
  listMine: catchAsync(async (req, res) => respond(res, await SupportService.listMine(req.user.id), 'Support tickets')),
  getMine: catchAsync(async (req, res) => respond(res, await SupportService.getMine(req.user.id, req.params.id), 'Support ticket')),
  create: catchAsync(async (req, res) => respond(res, await SupportService.create(req.user.id, req.body), 'Ticket created', httpStatus.CREATED)),
  addMessage: catchAsync(async (req, res) =>
    respond(res, await SupportService.addMessage(req.user.id, req.params.id, req.body.text, req.body.attachments), 'Message sent', httpStatus.CREATED),
  ),

  adminList: catchAsync(async (req, res) => {
    const p = parsePage(req.query);
    const { rows, total } = await SupportService.adminList(p, str(req.query.status));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Tickets', data: rows, meta: pageMeta(p, total) });
  }),
  adminDetail: catchAsync(async (req, res) => respond(res, await SupportService.adminDetail(req.params.id), 'Ticket')),
  adminReply: catchAsync(async (req, res) =>
    respond(res, await SupportService.adminReply(adminId(res), req.params.id, req.body.text), 'Reply sent', httpStatus.CREATED),
  ),
  adminSetStatus: catchAsync(async (req, res) =>
    respond(res, await SupportService.adminSetStatus(adminId(res), req.params.id, req.body.status as TicketStatus), 'Ticket updated'),
  ),
};
