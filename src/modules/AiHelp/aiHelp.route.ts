import express from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { USER_ROLE } from '../User/user.utils';
import { AiHelpService } from './aiHelp.service';

const bioSchema = z.object({
  body: z.object({
    draft: z.string().max(1000).optional(),
    tone: z.enum(['friendly', 'professional']).optional(),
  }).optional().default({}),
});

const bioSuggest = catchAsync(async (req, res) => {
  const data = await AiHelpService.bioSuggest(req.user.id, req.body ?? {});
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Bio suggestion', data });
});

const router = express.Router();
router.post('/bio-suggest', auth(USER_ROLE.creator, USER_ROLE.both), validateRequest(bioSchema), bioSuggest);

export const AiHelpRoutes = router;
