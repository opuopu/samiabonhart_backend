import httpStatus from 'http-status';
import type { GearCamera } from '../../../generated/prisma/client';
import AppError, { codedError } from '../../errors/AppError';
import { canReapplyAt } from '../CreatorAccess/creatorAccess.service';
import { REAPPLY_TOO_SOON } from '../CreatorAccess/creatorAccess.constant';
import { contactBlocked, firstBlockedField } from '../../lib/contactBlocker';
import { isPlus } from '../../lib/plus';
import { ruleNumber } from '../../lib/ruleNumber';
import { dayText } from '../../lib/dateText';
import { prisma } from '../../lib/prisma';
import { hasNowJob, lockNowJobs } from './availableNow';
import { AVAILABLE_NOW_FLOOR_MIN, FREE_PROFILE_STYLES, needsGear } from './creatorProfile.constant';
import { recordViolation } from '../Strike/violation.service';
import { recalcCreatorMarket } from '../SignupArea/market.service';
import { autoApprove, autoApproveReason } from './creatorApproval';
import { assertSelfLive, LIVE_WHERE } from './creatorLive';
import { assertCreatorReady, SUBMIT_NEEDS } from '../CreatorSetup/creatorSetup.readiness';
import { GENRE_LINKS_SELECT, assertActiveGenres, replaceCreatorGenres, tagsOf } from '../Genre/genre.links';

type TUpdate = {
  displayName?: string;
  bio?: string;
  city?: string;
  skills?: string[];
  languages?: string[];
  level?: string | null;
  gearCamera?: GearCamera;
  gearCameras?: GearCamera[];
  gearCameraOther?: string | null;
  gearModel?: string;
  gear?: string[];
  travelRadiusMi?: number;
  availability?: Record<string, unknown>;
  vacationUntil?: string | null;
  online?: boolean;
  profileStyle?: string;
  genreIds?: string[];
};

/** The caller's own creator profile, or 404. Used by Offer and Portfolio for owner checks. */
export const getOwnCreator = async (userId: string) => {
  const creator = await prisma.creatorProfile.findUnique({ where: { userId } });
  if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'You do not have a creator profile yet');
  return creator;
};

/** The own profile with its genre tags (GET /creator/me). */
const getOwnView = async (userId: string) => {
  const creator = await prisma.creatorProfile.findUnique({ where: { userId }, include: { genres: GENRE_LINKS_SELECT } });
  if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'You do not have a creator profile yet');
  const { genres, ...rest } = creator;
  return { ...rest, genres: tagsOf(genres), needsGear: needsGear(rest) };
};

/** R8: no contact details in bios, names or specialties. */
const checkText = async (userId: string, input: TUpdate) => {
  const bad = firstBlockedField({
    displayName: input.displayName,
    bio: input.bio,
    city: input.city,
    skills: input.skills?.join(' '),
    gearModel: input.gearModel,
    gearCameraOther: input.gearCameraOther ?? undefined,
  });
  if (bad) {
    await recordViolation(userId, bad === 'displayName' ? 'NAME' : 'BIO', bad);
    throw new AppError(httpStatus.BAD_REQUEST, contactBlocked('in your profile'));
  }
};

const checkStyle = async (userId: string, style?: string) => {
  if (style && !(FREE_PROFILE_STYLES as readonly string[]).includes(style) && !(await isPlus(userId))) {
    throw new AppError(httpStatus.FORBIDDEN, 'This profile style needs Makora Plus');
  }
};

const mergeAvailability = (current: unknown, input: TUpdate) =>
  ({ ...((current as Record<string, unknown>) ?? {}), ...(input.availability ?? {}) }) as object;

/** Keeps the camera list, the first camera and the typed name in step, also when an older app sends only gearCamera. */
const cameraColumns = (input: TUpdate) => {
  const cameras = input.gearCameras ?? (input.gearCamera ? [input.gearCamera] : undefined);
  if (!cameras) return {};
  return { gearCameras: cameras, gearCamera: cameras[0], gearCameraOther: cameras.includes('OTHER') ? input.gearCameraOther ?? null : null };
};

// `online` is changed only through PATCH /me/online, which checks ID verification (VER-04).
const columns = (input: TUpdate) => {
  const { availability: _a, online: _o, genreIds: _g, vacationUntil, gearCamera: _c, gearCameras: _cs, gearCameraOther: _co, ...cols } = input;
  void _a; void _o; void _g; void _c; void _cs; void _co;
  return { ...cols, ...cameraColumns(input), ...(vacationUntil !== undefined && { vacationUntil: vacationUntil === null ? null : new Date(vacationUntil) }) };
};

const create = async (userId: string, input: TUpdate & { displayName: string }) => {
  const existing = await prisma.creatorProfile.findUnique({ where: { userId }, select: { id: true } });
  if (existing) throw new AppError(httpStatus.CONFLICT, 'Creator profile already exists');
  await checkText(userId, input);
  await checkStyle(userId, input.profileStyle);
  // The ID check may finish before the profile exists: start from the user's current ID status.
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { idStatus: true } });
  const ids = input.genreIds;
  if (ids) await assertActiveGenres(prisma, ids);
  // The links are created in the same statement as the profile.
  const created = await prisma.creatorProfile.create({
    data: {
      ...columns(input),
      displayName: input.displayName,
      userId,
      idStatus: user?.idStatus ?? 'NONE',
      availability: mergeAvailability({}, input),
      ...(ids && { genres: { create: ids.map((genreId) => ({ genreId })) } }),
    },
    include: { genres: GENRE_LINKS_SELECT },
  });
  const { genres, ...rest } = created;
  return { ...rest, ...(await recalcCreatorMarket(userId)), genres: tagsOf(genres), needsGear: needsGear(rest) };
};

const update = async (userId: string, input: TUpdate) => {
  const creator = await getOwnCreator(userId);
  await checkText(userId, input);
  await checkStyle(userId, input.profileStyle);
  const ids = input.genreIds;
  // Status is never touched here: approved creators stay approved.
  const args = {
    where: { id: creator.id }, // owner-only: id comes from the caller's own profile, never from the URL
    data: {
      ...columns(input),
      ...(input.availability && {
        availability: mergeAvailability(creator.availability, input),
      }),
    },
    include: { genres: GENRE_LINKS_SELECT },
  };
  const updated = ids
    ? await prisma.$transaction(async (tx) => {
        await replaceCreatorGenres(tx, creator.id, ids);
        return tx.creatorProfile.update(args);
      })
    : await prisma.creatorProfile.update(args);
  const { genres, ...rest } = updated;
  // The city name counts for a creator without a saved point.
  const market = input.city === undefined ? null : await recalcCreatorMarket(userId);
  return { ...rest, ...market, genres: tagsOf(genres), needsGear: needsGear(rest) };
};

/** "Available now" switch. On: ends by itself after AVAILABLE_NOW_MAX_MIN (8 hours at the least), and the old off reason is cleared (ADR-0019). Only a live creator can switch it on (ADR-0025), and never during a Now job. */
const setOnline = async (userId: string, online: boolean, now = new Date()) => {
  const creator = await getOwnCreator(userId);
  if (online) assertSelfLive(creator);
  const availableUntil = online ? new Date(now.getTime() + Math.max(AVAILABLE_NOW_FLOOR_MIN, await ruleNumber('AVAILABLE_NOW_MAX_MIN')) * 60_000) : null;
  return prisma.$transaction(async (tx) => {
    await lockNowJobs(tx, creator.id);
    if (online && (await hasNowJob(tx, creator.id, now))) {
      throw codedError(httpStatus.CONFLICT, 'You are on a Now job. You can be available now again when it ends.', 'ON_NOW_JOB');
    }
    return tx.creatorProfile.update({
      // Still live at the moment of writing, so a market or payout that closes meanwhile wins.
      where: { id: creator.id, ...(online ? LIVE_WHERE : {}) },
      data: { online, availableUntil, onlineOffReason: null, ...(online ? { nowIgnoredCount: 0 } : {}) },
    });
  });
};

/**
 * Send the profile for review (DRAFT or REJECTED -> PENDING). A declined creator waits
 * CREATOR_REAPPLY_DAYS after the decline: earlier answers 409 REAPPLY_TOO_SOON (ADR-0013).
 * A creator who is not ready gets 422 CREATOR_NOT_READY with the missing keys (ADR-0014).
 * Works from any city. Creators with a code are approved at once (ADR-0025).
 */
const submit = async (userId: string) => {
  const creator = await getOwnCreator(userId);
  if (creator.status === 'PENDING') return creator;
  if (creator.status === 'APPROVED') throw new AppError(httpStatus.CONFLICT, 'Your profile is already approved');
  if (creator.status === 'SUSPENDED') throw new AppError(httpStatus.FORBIDDEN, 'Your profile is suspended');
  const reapplyAt = await canReapplyAt(creator);
  if (reapplyAt && reapplyAt > new Date()) {
    throw codedError(httpStatus.CONFLICT, `You can submit again after ${dayText(reapplyAt)}.`, REAPPLY_TOO_SOON);
  }
  // Photo, name, place, genres and work samples must be done first: 422 CREATOR_NOT_READY. ID and payouts come later.
  await assertCreatorReady(userId, SUBMIT_NEEDS);
  const reason = await autoApproveReason(creator);
  if (reason) return autoApprove(creator, reason);
  // Only moves on from the status we read, so two taps cannot double-submit.
  const moved = await prisma.creatorProfile.updateMany({ where: { id: creator.id, status: creator.status }, data: { status: 'PENDING' } });
  if (moved.count === 0) throw new AppError(httpStatus.CONFLICT, 'Your profile changed. Please try again.');
  return { ...creator, status: 'PENDING' as const };
};

export const CreatorProfileService = { create, update, setOnline, submit, getOwn: getOwnCreator, getOwnView };
