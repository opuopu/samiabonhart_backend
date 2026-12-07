import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { ReportController } from './report.controller';
import { createReportSchema } from './report.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/reasons', anyUser, ReportController.reasons);
router.post('/', anyUser, validateRequest(createReportSchema), ReportController.create);

export const ReportRoutes = router;
