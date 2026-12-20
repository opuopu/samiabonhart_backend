import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import { UserController } from './user.controller';
import {
  createUserValidationSchema,
  deleteMeSchema,
  updateUserValidationSchema,
} from './user.validation';
import auth from '../../middlewares/auth';
import { adminOnly, refuseStaffRole, refuseStaffTarget, requireAdminRole } from '../Admin/admin.audit';
import { USER_ROLE } from './user.utils';

const router = express.Router();

// Same checks as /admin (two-step login, role). Staff logins change only under /admin/admins.
const staff = [...adminOnly, requireAdminRole];

// AUTH-11: delete my own account. Must sit above '/:id'.
router.delete(
  '/me',
  auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both),
  validateRequest(deleteMeSchema),
  UserController.deleteMe,
);

router.post(
  '/',
  ...staff,
  refuseStaffRole,
  validateRequest(createUserValidationSchema),
  UserController.createUser,
);

router.get('/', ...staff, UserController.getAllUsers);

// Admin only: the row holds email and location. Public profiles come from /profiles/:handle.
router.get('/:id', ...staff, UserController.findUserById);

router.patch(
  '/:id',
  ...staff,
  refuseStaffRole,
  refuseStaffTarget,
  validateRequest(updateUserValidationSchema),
  UserController.updateUserById,
);

router.delete('/:id', ...staff, refuseStaffTarget, UserController.deleteUserById);

export const UserRoutes = router;
