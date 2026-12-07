import express from 'express';
import auth from '../../middlewares/auth';
import { USER_ROLE } from '../User/user.utils';
import { FavoriteController } from './favorite.controller';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/', anyUser, FavoriteController.list);
router.put('/:creatorId', anyUser, FavoriteController.add);
router.delete('/:creatorId', anyUser, FavoriteController.remove);

export const FavoriteRoutes = router;
