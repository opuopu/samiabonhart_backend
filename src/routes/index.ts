import { Router } from 'express';
import { AuthRoutes } from '../modules/Auth/auth.route';
import { UserRoutes } from '../modules/User/user.route';
import { BookingRoutes } from '../modules/Booking/booking.route';
import { PaymentRoutes } from '../modules/Payment/payment.route';
import { CreditRoutes } from '../modules/Credit/credit.route';
import { DiscoveryRoutes } from '../modules/Discovery/discovery.route';
import { PlacesRoutes } from '../modules/Places/places.route';
import { ProfileViewRoutes } from '../modules/ProfileView/profileView.route';
import { ReviewRoutes } from '../modules/Review/review.route';
import { ReportRoutes } from '../modules/Report/report.route';
import { BlockRoutes } from '../modules/Block/block.route';
import { StrikeRoutes } from '../modules/Strike/strike.route';
import { SafetyRoutes } from '../modules/Safety/safety.route';
import { AdminRoutes } from '../modules/Admin/admin.route';
import { ProfileRoutes } from '../modules/Profile/profile.route';
import { CreatorProfileRoutes } from '../modules/CreatorProfile/creatorProfile.route';
import { ChatOfferRoutes } from '../modules/ChatOffer/chatOffer.route';
import { OfferRoutes } from '../modules/Offer/offer.route';
import { PortfolioRoutes } from '../modules/Portfolio/portfolio.route';
import { MediaRoutes, UploadRoutes } from '../modules/Upload/upload.route';
import { FavoriteRoutes } from '../modules/Favorite/favorite.route';
import { MessageRoutes } from '../modules/Message/message.route';
import { NotificationRoutes } from '../modules/Notification/notification.route';
import { DeviceRoutes } from '../modules/Device/device.route';
import { VerificationRoutes } from '../modules/Verification/verification.route';
import { CreatorSetupRoutes } from '../modules/CreatorSetup/creatorSetup.route';
import { PlusRoutes } from '../modules/Plus/plus.route';
import { MeetupRoutes } from '../modules/Meetup/meetup.route';
import { WorkshopRoutes } from '../modules/Workshop/workshop.route';
import { ContentRoutes } from '../modules/Content/content.route';
import { InviteRoutes } from '../modules/Invite/invite.route';
import { ReferralRoutes } from '../modules/Referral/referral.route';
import { PublicRoutes } from '../modules/Public/public.route';
import { AppVersionRoutes } from '../modules/AppVersion/appVersion.route';
import { CreatorAccessRoutes } from '../modules/CreatorAccess/creatorAccess.route';
import { AnalyticsRoutes } from '../modules/Analytics/analytics.route';
import { AssistantRoutes } from '../modules/Assistant/assistant.route';
import { AiHelpRoutes } from '../modules/AiHelp/aiHelp.route';
import { SupportRoutes } from '../modules/Support/support.route';
import { GenreRoutes } from '../modules/Genre/genre.route';
import { SignupAreaRoutes } from '../modules/SignupArea/signupArea.route';
import { AgencyLeadRoutes } from '../modules/AgencyLead/agencyLead.route';
import { StudioRoutes } from '../modules/Studio/studio.route';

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
  { path: '/bookings', route: BookingRoutes },
  { path: '/payments', route: PaymentRoutes },
  { path: '/credits', route: CreditRoutes },
  { path: '/', route: DiscoveryRoutes },
  { path: '/places', route: PlacesRoutes },
  { path: '/profile-views', route: ProfileViewRoutes },
  { path: '/reviews', route: ReviewRoutes },
  { path: '/reports', route: ReportRoutes },
  { path: '/blocks', route: BlockRoutes },
  { path: '/strikes', route: StrikeRoutes },
  { path: '/safety', route: SafetyRoutes },
  { path: '/admin', route: AdminRoutes },
  { path: '/', route: ProfileRoutes },
  { path: '/creator', route: CreatorProfileRoutes },
  { path: '/offers', route: OfferRoutes },
  { path: '/chat-offers', route: ChatOfferRoutes },
  { path: '/portfolio', route: PortfolioRoutes },
  { path: '/uploads', route: UploadRoutes },
  { path: '/media', route: MediaRoutes },
  { path: '/favorites', route: FavoriteRoutes },
  { path: '/devices', route: DeviceRoutes },
  { path: '/messages', route: MessageRoutes },
  { path: '/notifications', route: NotificationRoutes },
  { path: '/verification', route: VerificationRoutes },
  { path: '/creator', route: CreatorSetupRoutes },
  { path: '/plus', route: PlusRoutes },
  { path: '/meetups', route: MeetupRoutes },
  { path: '/workshops', route: WorkshopRoutes },
  { path: '/invites', route: InviteRoutes },
  { path: '/referrals', route: ReferralRoutes },
  { path: '/content', route: ContentRoutes },
  { path: '/public', route: PublicRoutes },
  { path: '/app', route: AppVersionRoutes },
  { path: '/creator-access', route: CreatorAccessRoutes },
  { path: '/analytics', route: AnalyticsRoutes },
  { path: '/assistant', route: AssistantRoutes },
  { path: '/ai', route: AiHelpRoutes },
  { path: '/support', route: SupportRoutes },
  { path: '/genres', route: GenreRoutes },
  { path: '/signup-area', route: SignupAreaRoutes },
  { path: '/studio', route: StudioRoutes },
  { path: '/agency', route: AgencyLeadRoutes },
];

moduleRoutes.forEach((route) => router.use(route.path, route.route));

export default router;
