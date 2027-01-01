import { Request, Response } from 'express';
import httpStatus from 'http-status';
import { pageMeta, parsePage, Page } from '../../lib/pagination';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { USER_ROLE } from '../User/user.utils';
import auth from '../../middlewares/auth';
import { requireStudio, requireStudioRead, studioCtx } from './studio.access';

const signedIn = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

/** Signed in, no Studio check. Only for GET /studio/access. */
export const anyUser = [signedIn];
export const canRead = [signedIn, requireStudioRead];
export const canWrite = [signedIn, requireStudio];

/** Handler that answers with what `fn` returns for the creator who asks. */
export const answer = (message: string, fn: (creatorId: string, req: Request) => Promise<unknown>, statusCode: number = httpStatus.OK) =>
  catchAsync(async (req: Request, res: Response) => {
    const data = await fn(studioCtx(res).creatorId, req);
    sendResponse(res, { statusCode, success: true, message, data });
  });

/** The same for a list with pages. */
export const answerList = (message: string, fn: (creatorId: string, page: Page, req: Request) => Promise<{ rows: unknown[]; total: number }>) =>
  catchAsync(async (req: Request, res: Response) => {
    const page = parsePage(req.query);
    const { rows, total } = await fn(studioCtx(res).creatorId, page, req);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data: rows, meta: pageMeta(page, total) });
  });
