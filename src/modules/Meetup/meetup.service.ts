import httpStatus from 'http-status';
import { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { isPlus } from '../../lib/plus';
import { isIdVerified } from '../../lib/idVerified';
import { prisma } from '../../lib/prisma';
import { roundCoord } from '../Profile/profile.constant';
import { closeEvent } from '../SeatPayment/eventCancel';
import {
  assertCardPayments, eventNeedsStripe, leavePaidSeat, openSeatPayment, resumeSeatPayment, seatKey, seatMoney,
} from '../SeatPayment/seatPayment.service';
import { seatRefundInfo } from '../SeatPayment/seatRefund';
import { meetupCancelled } from '../SeatPayment/seatPayment.store';
import { assertAreaOpen } from '../SignupArea/signupArea.service';
import { assertMeetupAccess } from '../Strike/meetupAccess';
import { ATTENDEE_SELECT, attendeesFor, blockedWith } from './meetup.attendees';
import { hostedMeetups, hostedStates } from './meetup.hosting';
import { tellHostOfRsvp } from './meetup.notify';
import { assertMeetupCapacity, assertMeetupPrice, assertMeetupText, lockMeetup, takenSeats } from './meetup.rules';

const MILES_TO_METERS = 1609.344;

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
  /** Seat price in cents. 0 or missing = free (COMM-07). */
  priceCents?: number;
};

/** Host a meetup: Plus + verified creator. Waits for admin approval before it is listed. */
export async function createMeetup(hostId: string, input: CreateMeetup, now = new Date()) {
  await assertMeetupAccess(hostId);
  await requirePlus(hostId);
  const u = await viewer(hostId);
  if (!['CREATOR', 'BOTH'].includes(u.role) || !isIdVerified(u)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only verified creators can host a meetup.');
  }
  await assertMeetupCapacity(input.capacity);
  if (input.startsAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'Start time must be in the future.');
  assertMeetupText(input);
  const priceCents = input.priceCents ?? 0;
  await assertMeetupPrice(hostId, priceCents);

  const lat = roundCoord(input.lat);
  const lng = roundCoord(input.lng);
  const meetup = await prisma.meetup.create({
    data: {
      hostId, title: input.title, description: input.description ?? null, placeText: input.placeText,
      lat, lng, startsAt: input.startsAt, capacity: input.capacity, priceCents, approved: false,
    },
  });
  await prisma.$executeRaw`UPDATE "meetups" SET "location" = ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography WHERE "id" = ${meetup.id}`;
  return meetup;
}

type Row = { id: string; title: string; lat: number | null; lng: number | null; startsAt: Date; placeText: string; capacity: number; priceCents: number; hostId: string; distanceM: number; going: number };

/**
 * Meetups near me. Free users get a locked preview (count + blurred placeholders, no details).
 * Plus users get the real list. `anywhere` (Plus, and only without a radius): no distance limit, nearest first.
 */
export async function listMeetups(userId: string, q: { lat: number; lng: number; radiusMi?: number; anywhere?: boolean }, now = new Date()) {
  const plus = await isPlus(userId);
  const point = Prisma.sql`ST_SetSRID(ST_MakePoint(${q.lng}, ${q.lat}), 4326)::geography`;
  const rawMax = await getBusinessRule<number>(plus ? 'PLUS_MAX_RADIUS_MI' : 'FREE_MAX_RADIUS_MI');
  // PLUS_MAX_RADIUS_MI 0 = no limit for Plus. Free always has a cap.
  const maxMi = plus && !(rawMax > 0) ? null : rawMax;
  // No limit: the asked radius is not capped; with none asked, nearby (free radius) is the default.
  const asked = q.radiusMi != null && Number.isFinite(q.radiusMi) && q.radiusMi > 0 ? q.radiusMi : undefined;
  const mi = maxMi == null ? (asked ?? (await getBusinessRule<number>('FREE_MAX_RADIUS_MI'))) : Math.min(asked ?? maxMi, maxMi);
  const anywhere = plus && !!q.anywhere && asked === undefined;
  const within = anywhere ? Prisma.sql`TRUE` : Prisma.sql`ST_DWithin(m."location", ${point}, ${mi * MILES_TO_METERS})`;
  const order = anywhere ? Prisma.sql`m."location" <-> ${point}, m."id"` : Prisma.sql`m."startsAt" ASC`;
  const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT m."id", m."title", m."startsAt", m."placeText", m."capacity", m."priceCents", m."hostId", m."lat", m."lng",
      ST_Distance(m."location", ${point}) AS "distanceM",
      (SELECT COUNT(*)::int FROM "meetup_rsvps" r WHERE r."meetupId" = m."id" AND r."paymentStatus" IN ('FREE', 'PAID')) AS "going"
    FROM "meetups" m
    WHERE m."approved" = true AND m."cancelledAt" IS NULL AND m."startsAt" > ${now} AND m."location" IS NOT NULL
      AND ${within}
      AND NOT EXISTS (SELECT 1 FROM "blocks" b WHERE (b."blockerId" = ${userId} AND b."blockedId" = m."hostId") OR (b."blockerId" = m."hostId" AND b."blockedId" = ${userId}))
    ORDER BY ${order} LIMIT 100`);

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
      id: r.id, title: r.title, startsAt: r.startsAt, placeText: r.placeText, capacity: r.capacity, priceCents: Number(r.priceCents ?? 0),
      going: Number(r.going), distanceMi: Math.round((r.distanceM / MILES_TO_METERS) * 10) / 10, hostId: r.hostId,
      // Never more exact than about 1 km.
      lat: r.lat == null ? null : roundCoord(r.lat), lng: r.lng == null ? null : roundCoord(r.lng),
    })),
  };
}

/** Detail: Plus, the host of this meetup, or someone with a seat in it. Who sees what about the attendees: meetup.attendees.ts. */
export async function getMeetup(userId: string, id: string) {
  const m = await prisma.meetup.findUnique({
    where: { id },
    select: {
      id: true, hostId: true, title: true, description: true, placeText: true, lat: true, lng: true,
      startsAt: true, capacity: true, approved: true, priceCents: true, cancelledAt: true,
      host: { select: { handle: true, displayName: true, avatarUrl: true } },
      rsvps: { select: { paymentStatus: true, amountCents: true, changedAt: true, user: { select: ATTENDEE_SELECT } } },
    },
  });
  const mine = m?.rsvps.find((r) => r.user.id === userId);
  // Whoever has a seat keeps the page when their Plus ends. So does someone refunded because it was cancelled.
  const seated = mine?.paymentStatus === 'FREE' || mine?.paymentStatus === 'PAID' || (mine?.paymentStatus === 'REFUNDED' && !!m && meetupCancelled(m));
  // Without Plus the answer is the same whether the meetup exists or not.
  if (m?.hostId !== userId && !seated) await requirePlus(userId);
  if (!m || (!m.approved && m.hostId !== userId)) throw new AppError(httpStatus.NOT_FOUND, 'Meetup not found');
  const { rsvps, ...rest } = m;
  const blocked = await blockedWith(userId);
  // Unpaid and refunded seats are not "going".
  const going = rsvps.filter((r) => r.paymentStatus !== 'PENDING' && r.paymentStatus !== 'REFUNDED');
  const paid = mine?.paymentStatus === 'PAID' ? mine : null;
  // Blocked by or blocking the host: not shown, unless they have a seat and need to reach it.
  if (blocked.has(m.hostId) && !mine) throw new AppError(httpStatus.NOT_FOUND, 'Meetup not found');
  return {
    ...rest,
    priceCents: m.priceCents ?? 0,
    cancelled: meetupCancelled(m),
    host: { firstName: firstName(m.host.displayName ?? m.host.handle), photoUrl: m.host.avatarUrl },
    attendees: await attendeesFor(userId, m.id, going.map((r) => r.user), blocked),
    going: going.length,
    myRsvp: mine ? { paymentStatus: mine.paymentStatus, amountCents: mine.amountCents } : null,
    /** What comes back when this person gives up their seat (or the one they could pay for). */
    refund: m.hostId === userId ? null : await seatRefundInfo({
      amountCents: paid ? paid.amountCents : (m.priceCents ?? 0), startsAt: m.startsAt, cancelled: meetupCancelled(m), fullRefund: !!paid?.changedAt,
    }),
    ...(m.hostId === userId ? (await hostedStates([m])).get(m.id) : {}),
  };
}

export const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? '';

type Tx = Prisma.TransactionClient;

/**
 * RSVP: Plus + verified ID, approved + upcoming meetup, capacity check.
 * Paid meetup (COMM-07): the seat is held as PENDING and the card sheet opens with `clientSecret`;
 * the webhook marks it PAID. Calling again while unpaid returns a fresh secret.
 */
export async function rsvp(userId: string, meetupId: string, now = new Date()) {
  await assertMeetupAccess(userId);
  await requirePlus(userId);
  const u = await viewer(userId);
  if (!isIdVerified(u)) throw new AppError(httpStatus.FORBIDDEN, 'Verify your ID to join a meetup.');
  // Joining is a client action (ADR-0025). A seat they already have is left alone.
  const seat = await prisma.meetupRsvp.findUnique({ where: { meetupId_userId: { meetupId, userId } }, select: { paymentStatus: true } });
  if (!seat || seat.paymentStatus === 'REFUNDED') await assertAreaOpen(userId);

  // A seat given back or not paid yet is not a seat.
  const blocked = seat && !['REFUNDED', 'PENDING'].includes(seat.paymentStatus) ? null : await blockedWith(userId);

  const checks = async (tx: Tx) => {
    await lockMeetup(tx, meetupId);
    const m = await tx.meetup.findUnique({ where: { id: meetupId }, select: { id: true, hostId: true, approved: true, startsAt: true, capacity: true, priceCents: true, cancelledAt: true } });
    if (!m || !m.approved || meetupCancelled(m) || blocked?.has(m.hostId)) throw new AppError(httpStatus.NOT_FOUND, 'Meetup not found');
    if (m.hostId === userId) throw new AppError(httpStatus.BAD_REQUEST, 'You are hosting this meetup.');
    if (m.startsAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'This meetup has already started.');
    const already = await tx.meetupRsvp.findUnique({ where: { meetupId_userId: { meetupId, userId } } });
    return { m, already };
  };
  const full = () => new AppError(httpStatus.CONFLICT, 'This meetup is full.');

  const first = await prisma.$transaction(async (tx) => {
    const { m, already } = await checks(tx);
    const price = m.priceCents ?? 0;
    if (already && already.paymentStatus !== 'REFUNDED') return { done: true as const, already, price };
    if (price > 0) return { done: false as const, already, price };
    if ((await takenSeats(tx, meetupId)) >= m.capacity) throw full();
    await tx.meetupRsvp.create({ data: { meetupId, userId } });
    return { done: true as const, already: null, price };
  });

  if (first.done && !first.already) {
    await tellHostOfRsvp(meetupId, userId);
    return { going: true, alreadyJoined: false, paymentPending: false, clientSecret: null };
  }
  if (first.done && first.already) {
    if (first.already.paymentStatus === 'PENDING' && first.already.paymentIntentId) {
      const sheet = await resumeSeatPayment(first.already.paymentIntentId, userId);
      return { going: false, alreadyJoined: true, paymentPending: true, ...sheet, amountCents: first.already.amountCents };
    }
    return { going: true, alreadyJoined: true, paymentPending: false, clientSecret: null };
  }

  // Paid seat. A seat given up with money kept cannot be booked again (the kept part still settles).
  assertCardPayments();
  const old = first.already;
  if (old?.paymentIntentId && (await seatMoney(prisma, seatKey('meetup', meetupId, old.paymentIntentId))).keptCents > 0) {
    throw new AppError(httpStatus.CONFLICT, 'You cancelled this meetup late, so you cannot join it again.');
  }
  const pay = await openSeatPayment('meetup', meetupId, userId, first.price, async (tx, paymentIntentId) => {
    const { m } = await checks(tx);
    if ((m.priceCents ?? 0) !== first.price) throw new AppError(httpStatus.CONFLICT, 'The price just changed. Open the meetup again.');
    if ((await takenSeats(tx, meetupId)) >= m.capacity) throw full();
    await tx.meetupRsvp.deleteMany({ where: { meetupId, userId, paymentStatus: 'REFUNDED' } });
    await tx.meetupRsvp.create({ data: { meetupId, userId, amountCents: first.price, paymentIntentId, paymentStatus: 'PENDING' } });
  });
  return { going: false, alreadyJoined: false, paymentPending: true, clientSecret: pay.clientSecret, customerId: pay.customerId, customerEphemeralKeySecret: pay.customerEphemeralKeySecret, amountCents: pay.amountCents };
}

/** Leave. Free: the RSVP is removed. Paid: refund by the member rules (full if early enough, or if the time or place changed). */
export async function cancelRsvp(userId: string, meetupId: string, now = new Date()) {
  const r = await prisma.meetupRsvp.findUnique({ where: { meetupId_userId: { meetupId, userId } } });
  if (!r || r.paymentStatus === 'FREE' || !r.paymentIntentId) {
    await prisma.meetupRsvp.deleteMany({ where: { meetupId, userId } });
    return { going: false, refundCents: 0 };
  }
  const m = await prisma.meetup.findUnique({ where: { id: meetupId }, select: { hostId: true, startsAt: true, cancelledAt: true } });
  if (!m) throw new AppError(httpStatus.NOT_FOUND, 'Meetup not found');
  const { refundCents } = await leavePaidSeat({
    kind: 'meetup', eventId: meetupId, userId, hostId: m.hostId, amountCents: r.amountCents, paymentIntentId: r.paymentIntentId,
    paymentStatus: r.paymentStatus, startsAt: m.startsAt, cancelled: meetupCancelled(m), createdAt: r.createdAt, fullRefund: r.changedAt != null,
  }, now);
  return { going: false, refundCents };
}

/**
 * Host (or an admin, hostId = null) cancels: the meetup gets `cancelledAt` (hidden, cannot be joined) and everyone who paid
 * is refunded in full. Running it again finishes refunds that failed the first time.
 */
export async function cancelMeetup(hostId: string | null, meetupId: string, now = new Date(), reason?: string) {
  const m = await prisma.meetup.findUnique({ where: { id: meetupId }, select: { id: true, hostId: true, title: true, startsAt: true, cancelledAt: true } });
  if (!m || (hostId && m.hostId !== hostId)) throw new AppError(httpStatus.NOT_FOUND, 'Meetup not found');
  if (!meetupCancelled(m) && m.startsAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'This meetup has already started.');
  const paid = await eventNeedsStripe('meetup', meetupId);
  if (paid) assertCardPayments();
  const first = (await prisma.meetup.updateMany({ where: { id: meetupId, cancelledAt: null }, data: { cancelledAt: now } })).count === 1;
  const res = await closeEvent('meetup', m, { byHost: !!hostId, first, paid, reason });
  return { cancelled: true, ...res };
}

export const MeetupService = { createMeetup, listMeetups, hostedMeetups, getMeetup, rsvp, cancelRsvp, cancelMeetup };
