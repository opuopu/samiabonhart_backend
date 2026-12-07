import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { CONTACT_BLOCKED_MESSAGE, firstBlockedField } from '../../lib/contactBlocker';
import { isPlus } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { ProfileViewService } from '../ProfileView/profileView.service';
import { isOwnMediaUrl } from '../Upload/upload.service';
import { PRIVATE_USER_SELECT, roundCoord } from './profile.constant';

type TUpdateMe = {
  displayName?: string;
  avatarUrl?: string | null;
  interests?: string[];
  placeName?: string;
  homeCity?: string;
  lat?: number;
  lng?: number;
};

const getMe = async (userId: string) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { ...PRIVATE_USER_SELECT, creator: true },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  return { ...user, isPlus: await isPlus(userId) };
};

const updateMe = async (userId: string, input: TUpdateMe) => {
  if (input.avatarUrl && !isOwnMediaUrl(userId, input.avatarUrl)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Avatar must be uploaded through Makora first');
  }
  const bad = firstBlockedField({
    displayName: input.displayName,
    placeName: input.placeName,
    homeCity: input.homeCity,
    interests: input.interests?.join(' '),
  });
  if (bad) throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);

  const { lat, lng, ...rest } = input;
  const data: Record<string, unknown> = { ...rest };
  if (lat !== undefined && lng !== undefined) {
    data.lat = roundCoord(lat);
    data.lng = roundCoord(lng);
  }
  return prisma.user.update({ where: { id: userId }, data, select: PRIVATE_USER_SELECT });
};

const updateSettings = async (
  userId: string,
  input: { privateBrowsing?: boolean; notificationPrefs?: Record<string, boolean> },
) => {
  const data: Record<string, unknown> = {};
  if (input.privateBrowsing !== undefined) {
    if (input.privateBrowsing && !(await isPlus(userId))) {
      throw new AppError(httpStatus.FORBIDDEN, 'Private browsing needs Makora Plus');
    }
    data.privateBrowsing = input.privateBrowsing;
  }
  if (input.notificationPrefs) {
    const cur = await prisma.user.findUnique({ where: { id: userId }, select: { notificationPrefs: true } });
    data.notificationPrefs = { ...((cur?.notificationPrefs as object) ?? {}), ...input.notificationPrefs };
  }
  return prisma.user.update({
    where: { id: userId },
    data,
    select: { privateBrowsing: true, notificationPrefs: true },
  });
};

/** Public view of someone else's profile. No email, exact place or settings. */
const getPublicByHandle = async (viewerId: string, handle: string) => {
  const user = await prisma.user.findUnique({
    where: { handle: handle.toLowerCase() },
    select: {
      id: true, handle: true, displayName: true, avatarUrl: true, homeCity: true, blueCheck: true, deletedAt: true,
      creator: {
        select: {
          id: true, displayName: true, bio: true, city: true, skills: true, online: true, travelRadiusMi: true,
          availability: true, profileStyle: true, trusted: true, ratingSum: true, ratingCount: true,
          completedCount: true, status: true,
          offers: { where: { active: true }, orderBy: { priceCents: 'asc' as const } },
          portfolio: { orderBy: [{ sort: 'asc' as const }] },
        },
      },
    },
  });
  if (!user || user.deletedAt) throw new AppError(httpStatus.NOT_FOUND, 'Profile not found');

  await ProfileViewService.record(viewerId, user.id); // skips self views and Plus private browsing

  const { deletedAt: _deleted, ...pub } = user;
  void _deleted;
  return pub;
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

export const ProfileService = { getMe, updateMe, updateSettings, getPublicByHandle, getInspiration };
