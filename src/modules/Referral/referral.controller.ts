import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { pageMeta, parsePage } from '../../lib/pagination';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import sendResponse from '../../utils/sendResponse';
import { isReferralRule, isWholeCents } from './referral.constant';
import { ReferralService } from './referral.service';
import { ReferralValidation as V } from './referral.validation';

export const ReferralController = {
  mine: catchAsync(async (req, res) => respond(res, await ReferralService.mine(req.user.id), 'Your referral code')),
  check: catchAsync(async (req, res) => {
    const { code } = V.checkQuery.parse(req.query);
    respond(res, await ReferralService.check(code), 'Referral code');
  }),
  redeem: catchAsync(async (req, res) => respond(res, await ReferralService.redeem(req.user.id, req.body.code), 'Referral code saved')),
  quote: catchAsync(async (req, res) => {
    const q = V.quoteQuery.parse(req.query);
    respond(res, await ReferralService.quote(req.user.id, q), 'Referral discount');
  }),
  list: catchAsync(async (req, res) => {
    const p = parsePage(req.query);
    const { rows, total } = await ReferralService.list(p, req.query);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Referral codes', data: rows, meta: pageMeta(p, total) });
  }),
  setActive: catchAsync(async (req, res) =>
    respond(res, await ReferralService.setActive(res.locals.adminId, req.params.id, req.body.active), 'Referral code updated')),
};

/** Runs before the shared business rule route: the two referral amounts must be whole cents, 0 or more. */
export function checkReferralRule(req: Request, _res: Response, next: NextFunction) {
  if (isReferralRule(req.params.key) && !isWholeCents(req.body?.value)) {
    return next(new AppError(httpStatus.BAD_REQUEST, 'This amount must be whole cents, 0 or more'));
  }
  next();
}
