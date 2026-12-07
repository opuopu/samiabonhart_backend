import express from 'express';
import auth from '../../middlewares/auth';
import { USER_ROLE } from '../User/user.utils';
import { ProfileViewController } from './profileView.controller';

const router = express.Router();

router.get(
  '/who-viewed',
  auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both),
  ProfileViewController.whoViewed,
);

export const ProfileViewRoutes = router;
