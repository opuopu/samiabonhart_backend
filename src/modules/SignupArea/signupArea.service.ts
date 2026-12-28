import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { prisma } from '../../lib/prisma';
import { USER_ROLE } from '../User/user.utils';
import { SIGNUP_AREA_CLOSED, SIGNUP_AREA_CLOSED_MESSAGE, SIGNUP_AREA_RULE } from './signupArea.constant';
import { hasPoint, inArea } from './signupArea.rules';

type TClientArea = { limited: boolean; allowed: boolean; needsPlace: boolean; waiting: boolean; openAreas: string[] };
/** `allowed` is always the answer for a client. `creator` people may set up a creator profile from any city (ADR-0025). */
export type TSignupArea = TClientArea & { creator: boolean };

/** A missing rule or any value other than true means no limit. */
export async function isAreaLimited(): Promise<boolean> {
  const value = await getBusinessRule(SIGNUP_AREA_RULE).catch(() => false);
  return value === true || value === 'true';
}

/** Passed the check: it stays that way, also when the person moves or the city closes. */
const markAllowed = (userId: string) =>
  prisma.$transaction(async (tx) => {
    await tx.user.updateMany({ where: { id: userId, signupAreaAt: null }, data: { signupAreaAt: new Date() } });
    await tx.signupWaitlist.deleteMany({ where: { userId } });
  });

/**
 * Run when an admin switches the limit on: people who finished sign-up while it was off are members and stay in.
 * Those still on the waiting list keep waiting.
 */
export const admitMembers = (tx: Pick<typeof prisma, 'user'>) =>
  tx.user.updateMany({ where: { signupAreaAt: null, acceptedTermsAt: { not: null }, signupWaitlist: null }, data: { signupAreaAt: new Date() } });

async function clientArea(userId: string): Promise<TClientArea> {
  // No limit: no queries at all.
  if (!(await isAreaLimited())) return { limited: false, allowed: true, needsPlace: false, waiting: false, openAreas: [] };
  const [user, cities] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { role: true, signupAreaAt: true, lat: true, lng: true, homeCity: true } }),
    prisma.city.findMany({ where: { signupOpen: true }, orderBy: { name: 'asc' }, select: { name: true, label: true, lat: true, lng: true, signupRadiusMi: true } }),
  ]);
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  const openAreas = cities.map((c) => c.label?.trim() || c.name);
  const allowed = !!user.signupAreaAt || user.role === USER_ROLE.admin || cities.some((c) => inArea(user, c));
  if (allowed) {
    if (!user.signupAreaAt) await markAllowed(userId);
    return { limited: true, allowed: true, needsPlace: false, waiting: false, openAreas };
  }
  const waiting = await prisma.signupWaitlist.count({ where: { userId, notifiedAt: null } });
  return { limited: true, allowed: false, needsPlace: !hasPoint(user) && !user.homeCity?.trim(), waiting: waiting > 0, openAreas };
}

/** Used a creator code, or has a creator profile. This never lets them in as a client. */
async function isCreatorPerson(userId: string): Promise<boolean> {
  const [codes, profiles] = await Promise.all([
    prisma.creatorAccessRedemption.count({ where: { userId } }),
    prisma.creatorProfile.count({ where: { userId } }),
  ]);
  return codes + profiles > 0;
}

export async function getArea(userId: string): Promise<TSignupArea> {
  const [area, creator] = await Promise.all([clientArea(userId), isCreatorPerson(userId)]);
  return { ...area, creator };
}

/** Throws 403 SIGNUP_AREA_CLOSED when Makora is not open where this person is. For clients: creators get no exception. */
export async function assertAreaOpen(userId: string): Promise<void> {
  if (!(await clientArea(userId)).allowed) throw codedError(httpStatus.FORBIDDEN, SIGNUP_AREA_CLOSED_MESSAGE, SIGNUP_AREA_CLOSED);
}

/**
 * Is Makora open at this point, for booking as a client? Inside an On market they are in from now on.
 * The point is not saved: a creator's place and market stay as they are.
 */
export async function checkPoint(userId: string, at: { lat: number; lng: number }): Promise<TSignupArea> {
  const area = await getArea(userId);
  if (area.allowed) return area;
  const cities = await prisma.city.findMany({ where: { signupOpen: true }, select: { name: true, lat: true, lng: true, signupRadiusMi: true } });
  if (!cities.some((c) => inArea({ ...at, homeCity: null }, c))) return { ...area, needsPlace: false };
  await markAllowed(userId);
  return { ...area, allowed: true, needsPlace: false, waiting: false };
}

/**
 * One row per user. Joining again keeps the row, and puts someone who was already notified back on the list.
 * `consent` true saves when they agreed to the email, false takes it back, and nothing sent leaves it as it is.
 */
export async function joinWaitlist(userId: string, place?: string, consent?: boolean): Promise<TSignupArea> {
  const area = await getArea(userId);
  if (area.allowed) return area;
  const agreed = consent === undefined ? {} : { consentAt: consent ? new Date() : null };
  await prisma.signupWaitlist.upsert({
    where: { userId },
    create: { userId, place: place || null, ...agreed },
    update: { notifiedAt: null, ...(place ? { place } : {}), ...agreed },
  });
  return { ...area, waiting: true };
}
