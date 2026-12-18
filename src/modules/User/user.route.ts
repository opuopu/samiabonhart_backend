import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import { UserController } from './user.controller';
import {
  createUserValidationSchema,
  deleteMeSchema,
  updateUserValidationSchema,
} from './user.validation';
import auth from '../../middlewares/auth';
import { USER_ROLE } from './user.utils';

const router = express.Router();

// AUTH-11: delete my own account. Must sit above '/:id'.
router.delete(
  '/me',
  auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both),
  validateRequest(deleteMeSchema),
  UserController.deleteMe,
);

router.post(
  '/',
  auth(USER_ROLE.admin),
  validateRequest(createUserValidationSchema),
  UserController.createUser,
);

router.get('/', auth(USER_ROLE.admin), UserController.getAllUsers);

// Admin only: the row holds email and location. Public profiles come from /profiles/:handle.
router.get('/:id', auth(USER_ROLE.admin), UserController.findUserById);

router.patch(
  '/:id',
  auth(USER_ROLE.admin),
  validateRequest(updateUserValidationSchema),
  UserController.updateUserById,
);

router.delete('/:id', auth(USER_ROLE.admin), UserController.deleteUserById);

export const UserRoutes = router;
