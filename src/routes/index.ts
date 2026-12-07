import { Router } from 'express';
import { AuthRoutes } from '../modules/Auth/auth.route';
import { UserRoutes } from '../modules/User/user.route';
import { DiscoveryRoutes } from '../modules/Discovery/discovery.route';
import { PlacesRoutes } from '../modules/Places/places.route';
import { ProfileViewRoutes } from '../modules/ProfileView/profileView.route';

type TModuleRoutes = {
  path: string;
  route: Router;
};

const router = Router();

const moduleRoutes: TModuleRoutes[] = [
  {
    path: '/auth',
    route: AuthRoutes,
  },
  {
    path: '/users',
    route: UserRoutes,
  },
  { path: '/', route: DiscoveryRoutes },
  { path: '/places', route: PlacesRoutes },
  { path: '/profile-views', route: ProfileViewRoutes },
];

moduleRoutes.forEach((route) => router.use(route.path, route.route));

export default router;
