import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { UploadController } from './upload.controller';
import { UploadValidation } from './upload.validation';

const router = express.Router();

router.post(
  '/presign',
  auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both),
  validateRequest(UploadValidation.presign),
  UploadController.presign,
);

/** Reads for media links; open like any image address. */
const media = express.Router();
media.get('/users/:userId/:purpose/:file', UploadController.read);

export const MediaRoutes = media;
export const UploadRoutes = router;
