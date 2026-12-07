import { Router } from 'express';
import { AuthRoutes } from '../modules/Auth/auth.route';
import { UserRoutes } from '../modules/User/user.route';
import { DiscoveryRoutes } from '../modules/Discovery/discovery.route';
import { PlacesRoutes } from '../modules/Places/places.route';
import { ProfileViewRoutes } from '../modules/ProfileView/profileView.route';
import { ReviewRoutes } from '../modules/Review/review.route';
import { ReportRoutes } from '../modules/Report/report.route';
import { BlockRoutes } from '../modules/Block/block.route';
import { StrikeRoutes } from '../modules/Strike/strike.route';
import { AdminRoutes } from '../modules/Admin/admin.route';
import { ProfileRoutes } from '../modules/Profile/profile.route';
import { CreatorProfileRoutes } from '../modules/CreatorProfile/creatorProfile.route';
import { OfferRoutes } from '../modules/Offer/offer.route';
import { PortfolioRoutes } from '../modules/Portfolio/portfolio.route';
import { UploadRoutes } from '../modules/Upload/upload.route';
import { FavoriteRoutes } from '../modules/Favorite/favorite.route';
import { DeviceRoutes } from '../modules/Device/device.route';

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
  { path: '/reviews', route: ReviewRoutes },
  { path: '/reports', route: ReportRoutes },
  { path: '/blocks', route: BlockRoutes },
  { path: '/strikes', route: StrikeRoutes },
  { path: '/admin', route: AdminRoutes },
  { path: '/', route: ProfileRoutes },
  { path: '/creator', route: CreatorProfileRoutes },
  { path: '/offers', route: OfferRoutes },
  { path: '/portfolio', route: PortfolioRoutes },
  { path: '/uploads', route: UploadRoutes },
  { path: '/favorites', route: FavoriteRoutes },
  { path: '/devices', route: DeviceRoutes },
];

moduleRoutes.forEach((route) => router.use(route.path, route.route));

export default router;
