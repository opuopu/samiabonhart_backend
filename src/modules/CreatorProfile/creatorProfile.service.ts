import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { CONTACT_BLOCKED_MESSAGE, firstBlockedField } from '../../lib/contactBlocker';
import { isPlus } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { FREE_PROFILE_STYLES } from './creatorProfile.constant';
import { recordViolation } from '../Strike/violation.service';

type TUpdate = {
  displayName?: string;
  bio?: string;
  city?: string;
  skills?: string[];
  languages?: string[];
  gear?: string[];
  travelRadiusMi?: number;
  availability?: Record<string, unknown>;
  vacationUntil?: string | null;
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
const checkText = async (userId: string, input: TUpdate) => {
  const bad = firstBlockedField({
    displayName: input.displayName,
    bio: input.bio,
    city: input.city,
    skills: input.skills?.join(' '),
    gear: input.gear?.join(' '),
  });
  if (bad) {
    await recordViolation(userId, bad === 'displayName' ? 'NAME' : 'BIO', bad);
    throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);
  }
};

const checkStyle = async (userId: string, style?: string) => {
  if (style && !(FREE_PROFILE_STYLES as readonly string[]).includes(style) && !(await isPlus(userId))) {
    throw new AppError(httpStatus.FORBIDDEN, 'This profile style needs Makora Plus');
  }
};

const mergeAvailability = (current: unknown, input: TUpdate) =>
  ({ ...((current as Record<string, unknown>) ?? {}), ...(input.availability ?? {}) }) as object;

// `online` is changed only through PATCH /me/online, which checks ID verification (VER-04).
const columns = (input: TUpdate) => {
  const { availability: _a, online: _o, vacationUntil, ...cols } = input;
  void _a; void _o;
  return { ...cols, ...(vacationUntil !== undefined && { vacationUntil: vacationUntil === null ? null : new Date(vacationUntil) }) };
};

const create = async (userId: string, input: TUpdate & { displayName: string }) => {
  const existing = await prisma.creatorProfile.findUnique({ where: { userId }, select: { id: true } });
  if (existing) throw new AppError(httpStatus.CONFLICT, 'Creator profile already exists');
  await checkText(userId, input);
  await checkStyle(userId, input.profileStyle);
  // The ID check may finish before the profile exists: start from the user's current ID status.
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { idStatus: true } });
  return prisma.creatorProfile.create({
    data: {
      ...columns(input),
      displayName: input.displayName,
      userId,
      idStatus: user?.idStatus ?? 'NONE',
      availability: mergeAvailability({}, input),
    },
  });
};

const update = async (userId: string, input: TUpdate) => {
  const creator = await getOwnCreator(userId);
  await checkText(userId, input);
  await checkStyle(userId, input.profileStyle);
  return prisma.creatorProfile.update({
    where: { id: creator.id }, // owner-only: id comes from the caller's own profile, never from the URL
    data: {
      ...columns(input),
      ...(input.availability && {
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
