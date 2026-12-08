import { NextFunction, Request, Response } from 'express';
import { assertCreatorAccess } from '../modules/CreatorAccess/creatorAccess.service';
import catchAsync from '../utils/catchAsync';

/** Use after auth(). 403 CREATOR_ACCESS_REQUIRED when the user has no creator access (ADR-0012). */
const requireCreatorAccess = catchAsync(async (req: Request, _res: Response, next: NextFunction) => {
  await assertCreatorAccess(req.user.id);
  next();
});

/** Same check, but only for CREATOR and BOTH users. For routes clients use too (ID check for meetups). */
export const requireCreatorAccessForCreators = catchAsync(async (req: Request, _res: Response, next: NextFunction) => {
  if (req.user.role === 'CREATOR' || req.user.role === 'BOTH') await assertCreatorAccess(req.user.id);
  next();
});

export default requireCreatorAccess;
