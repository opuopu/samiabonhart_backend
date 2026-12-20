import { Request, Response } from 'express';
import httpStatus from 'http-status';
import { pageMeta, parsePage } from '../../lib/pagination';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import sendResponse from '../../utils/sendResponse';
import { CreatorAccessService as S } from './creatorAccess.service';

const adminId = (res: Response): string => res.locals.adminId;

const status = catchAsync(async (req: Request, res: Response) => respond(res, await S.status(req.user.id), 'Creator access'));
const redeem = catchAsync(async (req: Request, res: Response) => respond(res, await S.redeem(req.user.id, req.body.code), 'Creator access granted'));
const check = catchAsync(async (req: Request, res: Response) => respond(res, await S.check(req.body.code), 'Code is valid'));
// Login is optional here: req.user is set only when a valid token was sent.
const createRequest = catchAsync(async (req: Request, res: Response) =>
  respond(res, await S.createRequest(req.user?.id, req.body), 'Request sent', httpStatus.CREATED));

const paged = (message: string, fn: (req: Request, res: Response, p: ReturnType<typeof parsePage>) => Promise<{ rows: unknown[]; total: number }>) =>
  catchAsync(async (req: Request, res: Response) => {
    const p = parsePage(req.query);
    const { rows, total } = await fn(req, res, p);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data: rows, meta: pageMeta(p, total) });
  });

export const CreatorAccessController = {
  status,
  check,
  redeem,
  createRequest,
  listCodes: paged('Creator codes', (req, res, p) => S.listCodes(adminId(res), p, req.query)),
  createCode: catchAsync(async (req, res) => respond(res, await S.createCode(adminId(res), req.body), 'Code created', httpStatus.CREATED)),
  bulkCodes: catchAsync(async (req, res) => respond(res, await S.bulkCodes(adminId(res), req.body), 'Codes created', httpStatus.CREATED)),
  sendCode: catchAsync(async (req, res) => respond(res, await S.sendCode(adminId(res), req.params.id, req.body?.email), 'Code sent')),
  updateCode: catchAsync(async (req, res) => respond(res, await S.updateCode(adminId(res), req.params.id, req.body), 'Code updated')),
  listRedemptions: paged('Redemptions', (req, res, p) => S.listRedemptions(adminId(res), req.params.id, p)),
  listRequests: paged('Creator access requests', (req, res, p) => S.listRequests(adminId(res), p, req.query)),
  approve: catchAsync(async (req, res) => respond(res, await S.approve(adminId(res), req.params.id), 'Request approved')),
  decline: catchAsync(async (req, res) => respond(res, await S.decline(adminId(res), req.params.id, req.body.reason), 'Request declined')),
};
