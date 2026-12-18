import express from 'express';
import auth from '../../middlewares/auth';
import { USER_ROLE } from '../User/user.utils';
import { DiscoveryController } from './discovery.controller';

const router = express.Router();
const anyUser = auth(USER_ROLE.client, USER_ROLE.creator, USER_ROLE.both, USER_ROLE.admin);

router.get('/creators', anyUser, DiscoveryController.creators);
router.get('/creators/featured', anyUser, DiscoveryController.featured);
// ADR-0020. Must sit above '/creators/:id'.
router.get('/creators/remote', anyUser, DiscoveryController.remote);
router.get('/creators/:id', anyUser, DiscoveryController.getCreator);
router.get('/creators/:id/availability', anyUser, DiscoveryController.availability);
router.get('/search', anyUser, DiscoveryController.search);
router.post('/discovery/smart-search', anyUser, DiscoveryController.smartSearch);
router.post(['/empty-state-seen', '/discovery/empty-state-seen'], anyUser, DiscoveryController.emptyStateSeen);
router.get('/cities', anyUser, DiscoveryController.cities);

export const DiscoveryRoutes = router;
