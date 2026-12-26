import httpStatus from 'http-status';
import type { DistanceUnit, MapVisibility } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { CONTACT_BLOCKED_MESSAGE, firstBlockedField } from '../../lib/contactBlocker';
import { isPlus } from '../../lib/plus';
import { TNotificationPrefs } from '../../lib/notificationPrefs';
import { areaVisible } from '../../lib/mapVisibility';
import { prisma } from '../../lib/prisma';
import { publicOnline } from '../CreatorProfile/availableNow';
import { needsGear } from '../CreatorProfile/creatorProfile.constant';
import { ProfileViewService } from '../ProfileView/profileView.service';
import { isOwnMediaUrl, publicUrlFor, userKeyPrefix } from '../Upload/upload.service';
import { PRIVATE_USER_SELECT, roundCoord } from './profile.constant';
import { LISTED_OFFER, offersFor } from '../Offer/offer.view';
import { recordViolation } from '../Strike/violation.service';
import { accessFor } from '../CreatorAccess/creatorAccess.service';
import { moderateUploads } from '../Moderation/moderation.service';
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
      select: { id: true, rating: true, text: true, createdAt: true, author: { select: { displayName: true, handle: true, avatarUrl: true } } },
    }),
  ]);
  const sum = reviews.reduce((n, r) => n + r.rating, 0);
  return {
    sessions: released.length,
    creatorsMet: new Set(released.map((b) => b.creatorId)).size,
    rating: reviews.length ? Math.round((sum / reviews.length) * 10) / 10 : null,
    ratingCount: reviews.length,
    reviews: reviews.slice(0, 10).map((r) => ({
      id: r.id, rating: r.rating, text: r.text, createdAt: r.createdAt,
      by: r.author.displayName || r.author.handle || null, avatarUrl: r.author.avatarUrl,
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
    throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);
  }

  const { lat, lng, genreIds, ...rest } = input;
  const data: Record<string, unknown> = { ...rest };
  if (lat !== undefined && lng !== undefined) {
    data.lat = roundCoord(lat);
    data.lng = roundCoord(lng);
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
  return updated;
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
          availability: true, profileStyle: true, trusted: true, ratingSum: true, ratingCount: true,
          gearCamera: true, gearModel: true, gear: true,
          completedCount: true, status: true,
          offers: { where: LISTED_OFFER, orderBy: { priceCents: 'asc' as const } },
          portfolio: { orderBy: [{ sort: 'asc' as const }] },
        },
      },
    },
  });
  if (!user || user.deletedAt || user.suspendedAt) throw new AppError(httpStatus.NOT_FOUND, 'Profile not found');

  await ProfileViewService.record(viewerId, user.id); // skips self views and Plus private browsing

  const { deletedAt: _deleted, suspendedAt: _suspended, mapVisibility, ...rest } = user;
  void _deleted;
  void _suspended;
  // Settings "Who can see your area": the city is the approximate area.
  const pub = (await areaVisible(viewerId, user.id, mapVisibility)) ? rest : { ...rest, homeCity: null };
  if (!pub.creator) return { ...pub, creator: null };
  return { ...pub, creator: { ...publicOnline(pub.creator), offers: await offersFor(viewerId, user.id, pub.creator.offers) } };
};

/** Client inspiration board: saved creators with a few portfolio pictures each. */
const getInspiration = (userId: string) =>
  prisma.favorite.findMany({
    where: { userId },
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
    throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);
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
