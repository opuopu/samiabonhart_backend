import express from 'express';
import auth from '../../middlewares/auth';
import { idempotency } from '../../middlewares/idempotency';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { ReviewController } from './review.controller';
import { createReviewSchema, replyReviewSchema } from './review.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.post('/', anyUser, idempotency, validateRequest(createReviewSchema), ReviewController.create);
router.put('/:id/reply', anyUser, validateRequest(replyReviewSchema), ReviewController.reply);
router.get('/creator/:creatorId', anyUser, ReviewController.listForCreator);

export const ReviewRoutes = router;
