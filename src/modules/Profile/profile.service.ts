import httpStatus from 'http-status';
import type { DistanceUnit, MapVisibility } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { contactBlocked, firstBlockedField } from '../../lib/contactBlocker';
import { isPlus } from '../../lib/plus';
import { TNotificationPrefs } from '../../lib/notificationPrefs';
import { areaVisible } from '../../lib/mapVisibility';
import { prisma } from '../../lib/prisma';
import { youBlocked } from '../Block/block.answer';
import { hiddenByBlock } from '../Block/block.hides';
import { publicOnline } from '../CreatorProfile/availableNow';
import { isLive } from '../CreatorProfile/creatorLive';
import { needsGear } from '../CreatorProfile/creatorProfile.constant';
import { savedWhere } from '../Favorite/favorite.service';
import { ProfileViewService } from '../ProfileView/profileView.service';
import { isOwnMediaUrl, publicUrlFor, userKeyPrefix } from '../Upload/upload.service';
import { PRIVATE_USER_SELECT, roundCoord } from './profile.constant';
import { reportedReviews } from '../Report/report.mine';
import { LISTED_OFFER, offersFor } from '../Offer/offer.view';
import { recordViolation } from '../Strike/violation.service';
import { accessFor } from '../CreatorAccess/creatorAccess.service';
import { recalcCreatorMarket } from '../SignupArea/market.service';
import { getArea } from '../SignupArea/signupArea.service';
import { hiddenUrls, moderateUploads } from '../Moderation/moderation.service';
import { PortfolioService } from '../Portfolio/portfolio.service';
import { GENRE_LINKS_SELECT, replaceUserGenres, tagsOf } from '../Genre/genre.links';

type TUpdateMe = {
  displayName?: string;
  bio?: string;
  avatarUrl?: string | null;
  coverUrl?: string | null;
  interests?: string[];
  genreIds?: string[];
  placeName?: string;
  homeCity?: string;
  lat?: number;
  lng?: number;
};

const getMe = async (userId: string) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { ...PRIVATE_USER_SELECT, creator: true, genres: GENRE_LINKS_SELECT },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  const [plus, creatorAccess] = await Promise.all([isPlus(userId), accessFor(userId)]);
  const { genres, creator, ...rest } = user;
  return { ...rest, creator: creator && { ...creator, needsGear: needsGear(creator) }, genres: tagsOf(genres), isPlus: plus, creatorAccess };
};

/** The signed-in user's own stats as a client, and what creators wrote about them. Nothing about anyone else except a reviewer's display name and avatar. */
const getMyStats = async (userId: string) => {
  const [released, reviews] = await Promise.all([
    prisma.booking.findMany({ where: { clientId: userId, status: 'RELEASED' }, select: { creatorId: true } }),
    prisma.review.findMany({
      where: { subjectId: userId, booking: { clientId: userId } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, rating: true, chips: true, text: true, createdAt: true, author: { select: { displayName: true, handle: true, avatarUrl: true } } },
    }),
  ]);
  const shown = reviews.slice(0, 10);
  const reported = await reportedReviews(userId, shown.map((r) => r.id));
  const sum = reviews.reduce((n, r) => n + r.rating, 0);
  return {
    sessions: released.length,
    creatorsMet: new Set(released.map((b) => b.creatorId)).size,
    rating: reviews.length ? Math.round((sum / reviews.length) * 10) / 10 : null,
    ratingCount: reviews.length,
    reviews: shown.map((r) => ({
      id: r.id, rating: r.rating, chips: r.chips, text: r.text, createdAt: r.createdAt,
      by: r.author.displayName || r.author.handle || null, avatarUrl: r.author.avatarUrl, reportedByMe: reported.has(r.id),
    })),
  };
};

const updateMe = async (userId: string, input: TUpdateMe) => {
  if (input.avatarUrl && !isOwnMediaUrl(userId, input.avatarUrl)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Avatar must be uploaded through Makora first');
  }
  if (input.coverUrl && !isOwnMediaUrl(userId, input.coverUrl, 'cover')) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Cover must be uploaded through Makora first');
  }
  const bad = firstBlockedField({
    displayName: input.displayName,
    bio: input.bio,
    placeName: input.placeName,
    homeCity: input.homeCity,
    interests: input.interests?.join(' '),
  });
  if (bad) {
    await recordViolation(userId, bad === 'displayName' ? 'NAME' : 'BIO', bad);
    throw new AppError(httpStatus.BAD_REQUEST, contactBlocked('in your profile'));
  }

  const { lat, lng, genreIds, ...rest } = input;
  const data: Record<string, unknown> = { ...rest };
  // A point without a city is the phone's position. It never moves a creator who chose a home city (ADR-0025).
  const phoneOnly = lat !== undefined && !input.homeCity;
  const creatorCity = phoneOnly ? (await prisma.creatorProfile.findUnique({ where: { userId }, select: { city: true } }))?.city : null;
  if (lat !== undefined && lng !== undefined && !creatorCity) {
    data.lat = roundCoord(lat);
    data.lng = roundCoord(lng);
    // The old place text belongs to the old point.
    if (input.homeCity && input.placeName === undefined) data.placeName = null;
  }
  const select = { ...PRIVATE_USER_SELECT, genres: GENRE_LINKS_SELECT };
  const saved =
    genreIds === undefined
      ? await prisma.user.update({ where: { id: userId }, data, select })
      : await prisma.$transaction(async (tx) => {
          await replaceUserGenres(tx, userId, genreIds);
          return tx.user.update({ where: { id: userId }, data, select });
        });
  const { genres, ...user } = saved;
  const updated = { ...user, genres: tagsOf(genres) };
  if (input.avatarUrl) moderateUploads(userId, [input.avatarUrl], 'avatar');
  if (input.coverUrl) moderateUploads(userId, [input.coverUrl], 'avatar');
  if (data.lat !== undefined) {
    // Discovery searches the geography column, so keep it in step with the rounded lat/lng.
    await prisma.$executeRaw`UPDATE "users" SET "location" = ST_SetSRID(ST_MakePoint(${data.lng as number}, ${data.lat as number}), 4326)::geography WHERE "id" = ${userId}`;
  }
  // A creator's shown city follows the point, whichever screen changed it.
  if (data.lat !== undefined && input.homeCity) {
    await prisma.creatorProfile.updateMany({ where: { userId }, data: { city: input.homeCity } });
  }
  // Before the answer, so a creator who moved is shown or hidden at once (ADR-0025).
  if (data.lat !== undefined || input.homeCity !== undefined) await recalcCreatorMarket(userId);
  // After the save, so a new place counts at once (ADR-0024).
  return { ...updated, signupArea: await getArea(userId) };
};

const updateSettings = async (
  userId: string,
  input: {
    privateBrowsing?: boolean;
    publicProfile?: boolean;
    notificationPrefs?: TNotificationPrefs;
    mapVisibility?: MapVisibility;
    distanceUnit?: DistanceUnit;
    language?: string;
  },
) => {
  const data: Record<string, unknown> = {};
  if (input.privateBrowsing !== undefined) {
    if (input.privateBrowsing && !(await isPlus(userId))) {
      throw new AppError(httpStatus.FORBIDDEN, 'Private browsing needs Makora Plus');
    }
    data.privateBrowsing = input.privateBrowsing;
  }
  if (input.publicProfile !== undefined) data.publicProfile = input.publicProfile;
  if (input.mapVisibility !== undefined) data.mapVisibility = input.mapVisibility;
  if (input.distanceUnit !== undefined) data.distanceUnit = input.distanceUnit;
  if (input.language !== undefined) data.language = input.language;
  if (input.notificationPrefs) {
    const cur = await prisma.user.findUnique({ where: { id: userId }, select: { notificationPrefs: true } });
    data.notificationPrefs = { ...((cur?.notificationPrefs as object) ?? {}), ...input.notificationPrefs };
  }
  return prisma.user.update({
    where: { id: userId },
    data,
    select: { privateBrowsing: true, publicProfile: true, notificationPrefs: true, mapVisibility: true, distanceUnit: true, language: true },
  });
};

/** Public view of someone else's profile. No email, exact place or settings. */
const getPublicByHandle = async (viewerId: string, handle: string) => {
  const user = await prisma.user.findUnique({
    where: { handle: handle.toLowerCase() },
    select: {
      id: true, handle: true, displayName: true, avatarUrl: true, coverUrl: true, bio: true, homeCity: true, blueCheck: true, deletedAt: true, suspendedAt: true,
      mapVisibility: true,
      creator: {
        select: {
          id: true, displayName: true, bio: true, city: true, skills: true, online: true, availableUntil: true, travelRadiusMi: true,
          profileStyle: true, trusted: true, ratingSum: true, ratingCount: true,
          gearCamera: true, gearCameras: true, gearCameraOther: true, gearModel: true, gear: true,
          completedCount: true, status: true, idStatus: true, payoutReady: true, marketOpen: true,
          offers: { where: LISTED_OFFER, orderBy: { priceCents: 'asc' as const } },
        },
      },
    },
  });
  if (!user || user.deletedAt || user.suspendedAt) throw new AppError(httpStatus.NOT_FOUND, 'Profile not found');
  const mine = await youBlocked(viewerId, user.id);
  if (mine) throw mine;
  if (await hiddenByBlock(viewerId, user.id)) throw new AppError(httpStatus.NOT_FOUND, 'Profile not found');

  await ProfileViewService.record(viewerId, user.id); // skips self views and Plus private browsing

  const { deletedAt: _deleted, suspendedAt: _suspended, mapVisibility, ...row } = user;
  void _deleted;
  void _suspended;
  const hidden = viewerId === user.id ? new Set<string>() : await hiddenUrls([row.avatarUrl, row.coverUrl]);
  const shownUrl = (url: string | null) => (url && !hidden.has(url) ? url : null);
  const rest = { ...row, avatarUrl: shownUrl(row.avatarUrl), coverUrl: shownUrl(row.coverUrl) };
  // Settings "Who can see your area": the city is the approximate area.
  const pub = (await areaVisible(viewerId, user.id, mapVisibility)) ? rest : { ...rest, homeCity: null };
  // Not live: other people see the person, not the creator page (ADR-0025).
  if (!pub.creator || (viewerId !== user.id && !isLive(pub.creator))) return { ...pub, creator: null };
  const { status: _status, idStatus: _id, payoutReady: _payout, marketOpen: _market, ...shown } = pub.creator;
  void _status;
  void _id;
  void _payout;
  void _market;
  const [offers, portfolio] = await Promise.all([offersFor(viewerId, user.id, pub.creator.offers), PortfolioService.listForCreator(viewerId, pub.creator.id)]);
  return { ...pub, creator: { ...publicOnline(shown), offers, portfolio } };
};

/** Client inspiration board: saved creators with a few portfolio pictures each. */
const getInspiration = (userId: string) =>
  prisma.favorite.findMany({
    where: savedWhere(userId),
    orderBy: { createdAt: 'desc' },
    select: {
      creator: {
        select: {
          id: true, displayName: true, skills: true,
          user: { select: { handle: true, avatarUrl: true } },
          portfolio: { orderBy: { sort: 'asc' }, take: 3, select: { id: true, mediaUrl: true, kind: true } },
        },
      },
    },
  });

const INSPIRATION_LIMIT = 60;
const IMAGE_KEY = /\.(jpe?g|png|webp|heic)$/i;

const listInspirationItems = (userId: string) =>
  prisma.inspirationItem.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });

/** Pin an uploaded picture. The key must sit inside the caller's own upload folder. */
const addInspiration = async (userId: string, input: { key: string; caption?: string }) => {
  const { key } = input;
  if (!key.startsWith(userKeyPrefix(userId)) || key.includes('..') || !IMAGE_KEY.test(key)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Image must be uploaded through Makora first');
  }
  if (firstBlockedField({ caption: input.caption })) {
    await recordViolation(userId, 'BIO', 'caption');
    throw new AppError(httpStatus.BAD_REQUEST, contactBlocked('in a caption'));
  }
  if ((await prisma.inspirationItem.count({ where: { userId } })) >= INSPIRATION_LIMIT) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Your inspiration board is full');
  }
  const item = await prisma.inspirationItem.create({
    data: { userId, mediaUrl: publicUrlFor(key), caption: input.caption ?? '' },
  });
  moderateUploads(userId, [item.mediaUrl], 'inspiration');
  return item;
};

const removeInspiration = async (userId: string, id: string) => {
  const item = await prisma.inspirationItem.findUnique({ where: { id } });
  if (!item || item.userId !== userId) throw new AppError(httpStatus.NOT_FOUND, 'Inspiration item not found');
  await prisma.inspirationItem.delete({ where: { id } });
  return { removed: true };
};

export const ProfileService = {
  getMe, getMyStats, updateMe, updateSettings, getPublicByHandle, getInspiration, listInspirationItems, addInspiration,
  removeInspiration,
};
