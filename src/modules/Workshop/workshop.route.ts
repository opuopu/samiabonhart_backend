import express from 'express';
import auth from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { ConfirmPayment } from '../Payment/payment.confirm.route';
import { USER_ROLE } from '../User/user.utils';
import { WorkshopController as C } from './workshop.controller';
import { WorkshopValidation as V } from './workshop.validation';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both);

router.get('/', anyUser, C.list);
router.post('/', anyUser, validateRequest(V.create), C.create);
router.get('/mine', anyUser, C.mine);
router.get('/hosting', anyUser, C.hosting);
router.get('/:id', anyUser, C.get);
router.patch('/:id', anyUser, validateRequest(V.update), C.update);
router.delete('/:id', anyUser, C.cancel);
router.put('/:id/enrol', anyUser, C.enrol);
router.delete('/:id/enrol', anyUser, C.leave);
router.post('/:id/confirm-payment', anyUser, ...ConfirmPayment.workshop);

export const WorkshopRoutes = router;
