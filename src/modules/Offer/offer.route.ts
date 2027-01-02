import express from 'express';
import auth from '../../middlewares/auth';
import requireCreatorAccess from '../../middlewares/requireCreatorAccess';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { OfferController } from './offer.controller';
import { OfferValidation } from './offer.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/mine', anyUser, OfferController.listMine);
router.get('/goal-hints', anyUser, OfferController.goalHints);
router.get('/creator/:creatorId', anyUser, OfferController.listForCreator);
router.post('/', anyUser, requireCreatorAccess, validateRequest(OfferValidation.create), OfferController.create);
router.patch('/:id', anyUser, requireCreatorAccess, validateRequest(OfferValidation.update), OfferController.update);
router.delete('/:id', anyUser, OfferController.remove);

export const OfferRoutes = router;
