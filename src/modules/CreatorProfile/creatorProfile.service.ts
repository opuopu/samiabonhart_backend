import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { CONTACT_BLOCKED_MESSAGE, firstBlockedField } from '../../lib/contactBlocker';
import { isPlus } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { FREE_PROFILE_STYLES } from './creatorProfile.constant';

type TUpdate = {
  displayName?: string;
  bio?: string;
  city?: string;
  skills?: string[];
  languages?: string[];
  gear?: string[];
  travelRadiusMi?: number;
  availability?: Record<string, unknown>;
  online?: boolean;
  profileStyle?: string;
};

/** The caller's own creator profile, or 404. Used by Offer and Portfolio for owner checks. */
export const getOwnCreator = async (userId: string) => {
  const creator = await prisma.creatorProfile.findUnique({ where: { userId } });
  if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'You do not have a creator profile yet');
  return creator;
};

/** R8: no contact details in bios, names or specialties. */
const checkText = (input: TUpdate) => {
  const bad = firstBlockedField({
    displayName: input.displayName,
    bio: input.bio,
    city: input.city,
    skills: input.skills?.join(' '),
    gear: input.gear?.join(' '),
  });
  if (bad) throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);
};

const checkStyle = async (userId: string, style?: string) => {
  if (style && !(FREE_PROFILE_STYLES as readonly string[]).includes(style) && !(await isPlus(userId))) {
    throw new AppError(httpStatus.FORBIDDEN, 'This profile style needs Makora Plus');
  }
};

// languages and gear have no columns yet; they ride inside `availability` JSON until the schema adds them.
const mergeAvailability = (current: unknown, input: TUpdate) => {
  const base = { ...((current as Record<string, unknown>) ?? {}), ...(input.availability ?? {}) };
  if (input.languages) base.languages = input.languages;
  if (input.gear) base.gear = input.gear;
  return base as object;
};

const columns = (input: TUpdate) => {
  const { languages: _l, gear: _g, availability: _a, ...cols } = input;
  void _l; void _g; void _a;
  return cols;
};

const create = async (userId: string, input: TUpdate & { displayName: string }) => {
  const existing = await prisma.creatorProfile.findUnique({ where: { userId }, select: { id: true } });
  if (existing) throw new AppError(httpStatus.CONFLICT, 'Creator profile already exists');
  checkText(input);
  await checkStyle(userId, input.profileStyle);
  return prisma.creatorProfile.create({
    data: { ...columns(input), displayName: input.displayName, userId, availability: mergeAvailability({}, input) },
  });
};

const update = async (userId: string, input: TUpdate) => {
  const creator = await getOwnCreator(userId);
  checkText(input);
  await checkStyle(userId, input.profileStyle);
  return prisma.creatorProfile.update({
    where: { id: creator.id }, // owner-only: id comes from the caller's own profile, never from the URL
    data: {
      ...columns(input),
      ...((input.availability || input.languages || input.gear) && {
        availability: mergeAvailability(creator.availability, input),
      }),
    },
  });
};

const setOnline = async (userId: string, online: boolean) => {
  const creator = await getOwnCreator(userId);
  return prisma.creatorProfile.update({ where: { id: creator.id }, data: { online } });
};

export const CreatorProfileService = { create, update, setOnline, getOwn: getOwnCreator };
