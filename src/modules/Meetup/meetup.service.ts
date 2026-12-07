import httpStatus from 'http-status';
import { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { checkContact } from '../../lib/contactBlocker';
import { getBusinessRule } from '../../lib/businessRules';
import { isPlus } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { roundCoord } from '../Profile/profile.constant';

const MILES_TO_METERS = 1609.344;
/** Words that mean the host is selling something. Meetups here are free to join (v1). */
const SELLING_RE = /\b(\$\s?\d|\d+\s?(usd|dollars?|bucks)|price|tickets?|buy|sale|discount|promo|pay\b|paid|fee\b|book\s+now)/i;

type Viewer = { idStatus: string; role: string; blueCheck: boolean };

async function viewer(userId: string): Promise<Viewer> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { idStatus: true, role: true, blueCheck: true } });
  if (!u) throw new AppError(httpStatus.UNAUTHORIZED, 'You are not authorized!');
  return u;
}

const requirePlus = async (userId: string) => {
  if (!(await isPlus(userId))) throw new AppError(httpStatus.FORBIDDEN, 'Meetups are for Makora Plus members.');
};

export type CreateMeetup = {
  title: string; description?: string; placeText: string; lat: number; lng: number; startsAt: Date; capacity: number;
};

/** Host a meetup: Plus + verified creator. Waits for admin approval before it is listed. */
export async function createMeetup(hostId: string, input: CreateMeetup, now = new Date()) {
  await requirePlus(hostId);
  const u = await viewer(hostId);
  if (!['CREATOR', 'BOTH'].includes(u.role) || u.idStatus !== 'VERIFIED') {
    throw new AppError(httpStatus.FORBIDDEN, 'Only verified creators can host a meetup.');
  }
  const [min, max] = await Promise.all([
    getBusinessRule<number>('MEETUP_CAPACITY_MIN'),
    getBusinessRule<number>('MEETUP_CAPACITY_MAX'),
  ]);
  if (input.capacity < min || input.capacity > max) {
    throw new AppError(httpStatus.BAD_REQUEST, `Capacity must be between ${min} and ${max}.`);
  }
  if (input.startsAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'Start time must be in the future.');
  const text = `${input.title} ${input.description ?? ''} ${input.placeText}`;
  if (SELLING_RE.test(text)) throw new AppError(httpStatus.BAD_REQUEST, 'Meetups cannot be used to sell. Remove prices and offers.');
  if (checkContact(text).blocked) throw new AppError(httpStatus.BAD_REQUEST, 'Remove contact details and links from your meetup.');

  const lat = roundCoord(input.lat);
  const lng = roundCoord(input.lng);
  const meetup = await prisma.meetup.create({
    data: {
      hostId, title: input.title, description: input.description ?? null, placeText: input.placeText,
      lat, lng, startsAt: input.startsAt, capacity: input.capacity, priceCents: 0, approved: false,
    },
  });
  await prisma.$executeRaw`UPDATE "meetups" SET "location" = ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography WHERE "id" = ${meetup.id}`;
  return meetup;
}

type Row = { id: string; title: string; startsAt: Date; placeText: string; capacity: number; hostId: string; distanceM: number; going: number };

/**
 * Meetups near me. Free users get a locked preview (count + blurred placeholders, no details).
 * Plus users get the real list.
 */
export async function listMeetups(userId: string, q: { lat: number; lng: number; radiusMi?: number }, now = new Date()) {
  const plus = await isPlus(userId);
  const maxMi = await getBusinessRule<number>(plus ? 'PLUS_MAX_RADIUS_MI' : 'FREE_MAX_RADIUS_MI');
  const radiusM = Math.min(q.radiusMi ?? maxMi, maxMi) * MILES_TO_METERS;
  const point = Prisma.sql`ST_SetSRID(ST_MakePoint(${q.lng}, ${q.lat}), 4326)::geography`;
  const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT m."id", m."title", m."startsAt", m."placeText", m."capacity", m."hostId",
      ST_Distance(m."location", ${point}) AS "distanceM",
      (SELECT COUNT(*)::int FROM "meetup_rsvps" r WHERE r."meetupId" = m."id") AS "going"
    FROM "meetups" m
    WHERE m."approved" = true AND m."startsAt" > ${now} AND m."location" IS NOT NULL
      AND ST_DWithin(m."location", ${point}, ${radiusM})
    ORDER BY m."startsAt" ASC LIMIT 100`);

  if (!plus) {
    const teaserMax = await getBusinessRule<number>('TEASER_MAX_COUNT');
    return {
      locked: true,
      count: rows.length,
      items: rows.slice(0, teaserMax).map(() => ({ locked: true })), // blurred cards, nothing readable
    };
  }
  return {
    locked: false,
    count: rows.length,
    items: rows.map((r) => ({
      id: r.id, title: r.title, startsAt: r.startsAt, placeText: r.placeText, capacity: r.capacity,
      going: Number(r.going), distanceMi: Math.round((r.distanceM / MILES_TO_METERS) * 10) / 10, hostId: r.hostId,
    })),
  };
}

/** Detail (Plus only). Attendees: first name + photo only. */
export async function getMeetup(userId: string, id: string) {
  await requirePlus(userId);
  const m = await prisma.meetup.findUnique({
    where: { id },
    select: {
      id: true, hostId: true, title: true, description: true, placeText: true, lat: true, lng: true,
      startsAt: true, capacity: true, approved: true,
      host: { select: { handle: true, displayName: true, avatarUrl: true } },
      rsvps: { select: { user: { select: { id: true, displayName: true, handle: true, avatarUrl: true } } } },
    },
  });
  if (!m || (!m.approved && m.hostId !== userId)) throw new AppError(httpStatus.NOT_FOUND, 'Meetup not found');
  const { rsvps, ...rest } = m;
  return {
    ...rest,
    host: { firstName: firstName(m.host.displayName ?? m.host.handle), photoUrl: m.host.avatarUrl },
    attendees: rsvps.map((r) => ({
      userId: r.user.id, firstName: firstName(r.user.displayName ?? r.user.handle), photoUrl: r.user.avatarUrl,
    })),
    going: rsvps.length,
  };
}

export const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? '';

/** RSVP: Plus + verified ID, approved + upcoming meetup, capacity check. */
export async function rsvp(userId: string, meetupId: string, now = new Date()) {
  await requirePlus(userId);
  const u = await viewer(userId);
  if (u.idStatus !== 'VERIFIED') throw new AppError(httpStatus.FORBIDDEN, 'Verify your ID to join a meetup.');

  return prisma.$transaction(async (tx) => {
    const m = await tx.meetup.findUnique({ where: { id: meetupId }, select: { id: true, hostId: true, approved: true, startsAt: true, capacity: true } });
    if (!m || !m.approved) throw new AppError(httpStatus.NOT_FOUND, 'Meetup not found');
    if (m.hostId === userId) throw new AppError(httpStatus.BAD_REQUEST, 'You are hosting this meetup.');
    if (m.startsAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'This meetup has already started.');
    const already = await tx.meetupRsvp.findUnique({ where: { meetupId_userId: { meetupId, userId } } });
    if (already) return { going: true, alreadyJoined: true };
    const count = await tx.meetupRsvp.count({ where: { meetupId } });
    if (count >= m.capacity) throw new AppError(httpStatus.CONFLICT, 'This meetup is full.');
    await tx.meetupRsvp.create({ data: { meetupId, userId } });
    return { going: true, alreadyJoined: false };
  });
}

export async function cancelRsvp(userId: string, meetupId: string) {
  await prisma.meetupRsvp.deleteMany({ where: { meetupId, userId } });
  return { going: false };
}

export const MeetupService = { createMeetup, listMeetups, getMeetup, rsvp, cancelRsvp };
