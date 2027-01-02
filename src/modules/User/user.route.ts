import express from 'express';
import rateLimit from 'express-rate-limit';
import validateRequest from '../../middlewares/validateRequest';
import { UserController } from './user.controller';
import {
  createUserValidationSchema,
  deleteMeSchema,
  updateUserValidationSchema,
} from './user.validation';
import auth from '../../middlewares/auth';
import { DataExportRoutes } from '../DataExport/dataExport.route';
import { adminOnly, refuseStaffRole, refuseStaffTarget, requireAdminRole } from '../Admin/admin.audit';
import { USER_ROLE } from './user.utils';

const router = express.Router();

// Same checks as /admin (two-step login, role). Staff logins change only under /admin/admins.
const staff = [...adminOnly, requireAdminRole];

// Slows down guessing of the password or code by someone holding a signed-in phone.
const deleteLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
});

// A copy of my own data.
router.use('/me/export', DataExportRoutes);

// AUTH-11: delete my own account. Must sit above '/:id'.
router.post('/me/delete-code', deleteLimit, auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both), UserController.deleteMeCode);
router.delete(
  '/me',
  deleteLimit,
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
