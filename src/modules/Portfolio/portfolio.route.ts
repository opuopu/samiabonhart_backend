import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { USER_ROLE } from '../User/user.utils';
import { PortfolioController } from './portfolio.controller';
import { PortfolioValidation } from './portfolio.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/mine', anyUser, PortfolioController.listMine);
router.get('/creator/:creatorId', anyUser, PortfolioController.listForCreator);
router.post('/', anyUser, validateRequest(PortfolioValidation.add), PortfolioController.add);
router.patch('/:id', anyUser, validateRequest(PortfolioValidation.sort), PortfolioController.updateSort);
router.delete('/:id', anyUser, PortfolioController.remove);

export const PortfolioRoutes = router;
