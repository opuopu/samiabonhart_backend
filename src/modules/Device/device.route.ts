import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { DeviceController } from './device.controller';
import { DeviceValidation } from './device.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.post('/', anyUser, validateRequest(DeviceValidation.register), DeviceController.register);
// DELETE with a body: the push token is long and should not sit in a URL log.
router.delete('/', anyUser, validateRequest(DeviceValidation.remove), DeviceController.remove);

export const DeviceRoutes = router;
