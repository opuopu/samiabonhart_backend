import express, { Request, Response } from 'express';
import httpStatus from 'http-status';
import auth from '../../middlewares/auth';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { USER_ROLE } from '../User/user.utils';
import { CreatorSetupService } from './creatorSetup.service';

const router = express.Router();

router.get(
  '/setup-checklist',
  auth(USER_ROLE.creator, USER_ROLE.both),
  catchAsync(async (req: Request, res: Response) => {
    const data = await CreatorSetupService.getChecklist(req.user.id);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Setup checklist', data });
  }),
);

router.get(
  '/earnings-goal',
  auth(USER_ROLE.creator, USER_ROLE.both),
  catchAsync(async (req: Request, res: Response) => {
    const data = await CreatorSetupService.getEarningsGoal(req.user.id);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Earnings goal defaults', data });
  }),
);

export const CreatorSetupRoutes = router;
