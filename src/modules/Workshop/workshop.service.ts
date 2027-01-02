import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { checkContact, contactBlocked } from '../../lib/contactBlocker';
import { isIdVerified } from '../../lib/idVerified';
import { prisma } from '../../lib/prisma';
import { MIN_SEAT_PRICE_CENTS, seatRule } from '../SeatPayment/seatPayment.rules';
import { closeEvent } from '../SeatPayment/eventCancel';
import {
  assertCardPayments, eventNeedsStripe, leavePaidSeat, openSeatPayment, resumeSeatPayment, seatKey, seatMoney,
} from '../SeatPayment/seatPayment.service';
import { seatRefundInfo } from '../SeatPayment/seatRefund';
import { TAKEN_STATUSES, workshopCancelled } from '../SeatPayment/seatPayment.store';
import { blockedWith } from '../Meetup/meetup.attendees';
import { assertAreaOpen } from '../SignupArea/signupArea.service';
import { MILES_TO_METERS } from '../Discovery/discovery.constant';
import { haversineMi, roundMi } from '../Discovery/discovery.service';

// COMM-02: workshops with seats and payment. Same card, fee and refund pattern as paid meetups.

type Tx = Prisma.TransactionClient;

const SELECT = {
  id: true, hostId: true, title: true, startsAt: true, durationMin: true, priceCents: true, seats: true, placeText: true, learn: true, cancelledAt: true,
  host: { select: { id: true, displayName: true, handle: true, avatarUrl: true } },
} as const;

type TWorkshopRow = { seats: number; cancelledAt: Date | null; [k: string]: unknown };

const view = <T extends TWorkshopRow>(w: T, taken: number) => ({
  ...w,
  cancelled: workshopCancelled(w),
  seatsLeft: Math.max(0, w.seats - taken),
});

const takenSeats = (db: Tx | typeof prisma, workshopId: string) =>
  db.workshopEnrolment.count({ where: { workshopId, paymentStatus: { in: TAKEN_STATUSES } } });

const notFound = () => new AppError(httpStatus.NOT_FOUND, 'Workshop not found');

/** "Near you": workshops whose host lives within this many miles of the viewer's saved area. */
export const WORKSHOP_NEAR_MI = 25;

/**
 * Upcoming workshops. With `near`, only those whose host is within WORKSHOP_NEAR_MI of the viewer's
 * saved area (all of them while the viewer has no area). Each gets whole-mile `distanceMi` or null;
 * the host's point itself never leaves the server, and a host who hides their area gets no distance.
 */
export async function listWorkshops(viewerId?: string, opts: { near?: boolean } = {}, now = new Date()) {
  const [me, rows] = await Promise.all([
    viewerId ? prisma.user.findUnique({ where: { id: viewerId }, select: { lat: true, lng: true } }) : null,
    prisma.workshop.findMany({
      where: { startsAt: { gt: now }, cancelledAt: null },
      orderBy: { startsAt: 'asc' },
      take: 100,
      select: {
        ...SELECT,
        host: { select: { ...SELECT.host.select, lat: true, lng: true, mapVisibility: true } },
        _count: { select: { enrolments: { where: { paymentStatus: { in: TAKEN_STATUSES } } } } },
      },
    }),
  ]);
  const out = rows.map(({ _count, host: { lat, lng, mapVisibility, ...host }, ...w }) => {
    const miles = me?.lat == null || me.lng == null || lat == null || lng == null ? null : haversineMi(me.lat, me.lng, lat, lng);
    return { w: { ...view({ ...w, host }, _count.enrolments), distanceMi: miles == null || mapVisibility !== 'EVERYONE' ? null : roundMi(miles * MILES_TO_METERS) }, miles };
  });
  const hasArea = me?.lat != null && me.lng != null;
  return out.filter(({ miles }) => !opts.near || !hasArea || (miles != null && miles <= WORKSHOP_NEAR_MI)).map(({ w }) => w);
}

/** Detail with seats left and the viewer's own enrolment (if any). */
export async function getWorkshop(userId: string, id: string) {
  const w = await prisma.workshop.findUnique({ where: { id }, select: SELECT });
  if (!w) throw notFound();
  const [taken, mine] = await Promise.all([
    takenSeats(prisma, id),
    prisma.workshopEnrolment.findFirst({ where: { workshopId: id, userId }, select: { paymentStatus: true, amountCents: true } }),
  ]);
  /** What comes back when this person gives up their seat (or the one they could pay for). */
  const refund = w.hostId === userId ? null : await seatRefundInfo({
    amountCents: mine?.paymentStatus === 'PAID' ? mine.amountCents : w.priceCents, startsAt: w.startsAt, cancelled: workshopCancelled(w),
  });
  return { ...view(w, taken), isHost: w.hostId === userId, myEnrolment: mine, refund };
}

// ---------- host ----------

async function requireHost(userId: string) {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, idStatus: true, blueCheck: true } });
  if (!u || !['CREATOR', 'BOTH'].includes(u.role) || !isIdVerified(u)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only verified creators can host a workshop.');
  }
}

export type TWorkshopInput = {
  title: string; placeText: string; startsAt: Date; durationMin: number; seats: number; priceCents: number; learn?: string[];
};

async function checkInput(hostId: string, w: Partial<TWorkshopInput>, now: Date) {
  if (w.startsAt && w.startsAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'Start time must be in the future.');
  if (w.seats !== undefined) {
    const max = await seatRule('WORKSHOP_SEATS_MAX');
    if (w.seats < 1 || w.seats > max) throw new AppError(httpStatus.BAD_REQUEST, `Seats must be between 1 and ${max}.`);
  }
  if (w.priceCents !== undefined && w.priceCents > 0) {
    if (w.priceCents < MIN_SEAT_PRICE_CENTS) throw new AppError(httpStatus.BAD_REQUEST, `A paid workshop costs at least ${MIN_SEAT_PRICE_CENTS} cents.`);
    // The host is paid through the creator payout account.
    if (!(await prisma.creatorProfile.findUnique({ where: { userId: hostId }, select: { id: true } }))) {
      throw new AppError(httpStatus.FORBIDDEN, 'Set up your creator profile before hosting a paid workshop.');
    }
  }
  const text = [w.title, w.placeText, ...(w.learn ?? [])].filter(Boolean).join(' ');
  if (text && checkContact(text).blocked) throw new AppError(httpStatus.BAD_REQUEST, contactBlocked('in a workshop'));
}

export async function createWorkshop(hostId: string, input: TWorkshopInput, now = new Date()) {
  await requireHost(hostId);
  await checkInput(hostId, input, now);
  const w = await prisma.workshop.create({
    data: {
      hostId, title: input.title, placeText: input.placeText, startsAt: input.startsAt, durationMin: input.durationMin,
      seats: input.seats, priceCents: input.priceCents, learn: input.learn ?? [],
    },
    select: SELECT,
  });
  return view(w, 0);
}

/** Host edits. Once someone has a seat, price and time are fixed and seats cannot drop below those taken. */
export async function updateWorkshop(hostId: string, id: string, patch: Partial<TWorkshopInput>, now = new Date()) {
  const w = await prisma.workshop.findUnique({ where: { id }, select: { hostId: true, startsAt: true, seats: true, cancelledAt: true } });
  if (!w || w.hostId !== hostId) throw notFound();
  if (workshopCancelled(w)) throw new AppError(httpStatus.BAD_REQUEST, 'This workshop is cancelled.');
  if (w.startsAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'This workshop has already started.');
  await checkInput(hostId, patch, now);
  const taken = await takenSeats(prisma, id);
  const used = taken > 0 || (await prisma.workshopEnrolment.count({ where: { workshopId: id } })) > 0;
  if (used && (patch.priceCents !== undefined || patch.startsAt !== undefined)) {
    throw new AppError(httpStatus.CONFLICT, 'People have enrolled, so price and time cannot change. Cancel the workshop instead.');
  }
  if (patch.seats !== undefined && patch.seats < taken) {
    throw new AppError(httpStatus.CONFLICT, `${taken} seats are already taken.`);
  }
  const updated = await prisma.workshop.update({ where: { id }, data: { ...patch, ...(patch.startsAt ? { reminderAt: null } : {}) }, select: SELECT });
  return view(updated, taken);
}

/**
 * Host (or admin, hostId = null) cancels: the workshop gets `cancelledAt` (hidden, cannot be joined) and everyone who paid is
 * refunded in full. Running it again finishes refunds that failed the first time.
 */
export async function cancelWorkshop(hostId: string | null, id: string, now = new Date(), reason?: string) {
  const w = await prisma.workshop.findUnique({ where: { id }, select: { hostId: true, title: true, startsAt: true, cancelledAt: true } });
  if (!w || (hostId && w.hostId !== hostId)) throw notFound();
  if (!workshopCancelled(w) && w.startsAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'This workshop has already started.');
  const paid = await eventNeedsStripe('workshop', id);
  if (paid) assertCardPayments();
  const first = (await prisma.workshop.updateMany({ where: { id, cancelledAt: null }, data: { cancelledAt: now } })).count === 1;
  const res = await closeEvent('workshop', { id, hostId: w.hostId, title: w.title }, { byHost: !!hostId, first, paid, reason });
  return { cancelled: true, ...res };
}

export async function hostedWorkshops(hostId: string) {
  const rows = await prisma.workshop.findMany({
    where: { hostId },
    orderBy: { startsAt: 'desc' },
    take: 100,
    select: { ...SELECT, _count: { select: { enrolments: { where: { paymentStatus: { in: TAKEN_STATUSES } } } } } },
  });
  return rows.map(({ _count, ...w }) => ({ ...view(w, _count.enrolments), enrolled: _count.enrolments }));
}

// ---------- member ----------

/**
 * Enrol. Free: seat is taken now. Paid: seat is held as PENDING and the card sheet opens with
 * `clientSecret`; the webhook marks it PAID. Calling again while unpaid returns a fresh secret.
 */
export async function enrol(userId: string, workshopId: string, now = new Date()) {
  // Joining is a client action (ADR-0025). A seat they already have is left alone.
  const seat = await prisma.workshopEnrolment.findFirst({ where: { workshopId, userId }, select: { paymentStatus: true } });
  if (!seat || seat.paymentStatus === 'REFUNDED') await assertAreaOpen(userId);
  // A seat given back or not paid yet is not a seat.
  const blocked = seat && !['REFUNDED', 'PENDING'].includes(seat.paymentStatus) ? null : await blockedWith(userId);

  const checks = async (tx: Tx) => {
    const w = await tx.workshop.findUnique({ where: { id: workshopId }, select: { hostId: true, startsAt: true, seats: true, priceCents: true, cancelledAt: true } });
    if (!w || workshopCancelled(w) || blocked?.has(w.hostId)) throw notFound();
    if (w.hostId === userId) throw new AppError(httpStatus.BAD_REQUEST, 'You are hosting this workshop.');
    if (w.startsAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'This workshop has already started.');
    const already = await tx.workshopEnrolment.findFirst({ where: { workshopId, userId } });
    return { w, already };
  };
  const full = () => new AppError(httpStatus.CONFLICT, 'This workshop is full.');

  const first = await prisma.$transaction(async (tx) => {
    const { w, already } = await checks(tx);
    if (already && already.paymentStatus !== 'REFUNDED') return { done: true as const, already, price: w.priceCents };
    if (w.priceCents > 0) return { done: false as const, already, price: w.priceCents };
    if ((await takenSeats(tx, workshopId)) >= w.seats) throw full();
    await tx.workshopEnrolment.create({ data: { workshopId, userId } });
    return { done: true as const, already: null, price: 0 };
  });

  if (first.done && !first.already) return { enrolled: true, paymentPending: false, clientSecret: null, amountCents: 0 };
  if (first.done && first.already) {
    if (first.already.paymentStatus === 'PENDING' && first.already.paymentIntentId) {
      const sheet = await resumeSeatPayment(first.already.paymentIntentId, userId);
      return { enrolled: false, paymentPending: true, ...sheet, amountCents: first.already.amountCents };
    }
    return { enrolled: true, paymentPending: false, clientSecret: null, amountCents: first.already.amountCents };
  }

  assertCardPayments();
  const old = first.already;
  if (old?.paymentIntentId && (await seatMoney(prisma, seatKey('workshop', workshopId, old.paymentIntentId))).keptCents > 0) {
    throw new AppError(httpStatus.CONFLICT, 'You cancelled this workshop late, so you cannot enrol again.');
  }
  const pay = await openSeatPayment('workshop', workshopId, userId, first.price, async (tx, paymentIntentId) => {
    const { w } = await checks(tx);
    if ((await takenSeats(tx, workshopId)) >= w.seats) throw full();
    await tx.workshopEnrolment.deleteMany({ where: { workshopId, userId, paymentStatus: 'REFUNDED' } });
    await tx.workshopEnrolment.create({ data: { workshopId, userId, amountCents: first.price, paymentIntentId, paymentStatus: 'PENDING' } });
  });
  return { enrolled: false, paymentPending: true, clientSecret: pay.clientSecret, customerId: pay.customerId, customerEphemeralKeySecret: pay.customerEphemeralKeySecret, amountCents: pay.amountCents };
}

/** Leave. Free: enrolment removed. Paid: refund by the member rules (full if early enough). */
export async function leave(userId: string, workshopId: string, now = new Date()) {
  const e = await prisma.workshopEnrolment.findFirst({ where: { workshopId, userId } });
  if (!e || e.paymentStatus === 'FREE' || !e.paymentIntentId) {
    await prisma.workshopEnrolment.deleteMany({ where: { workshopId, userId } });
    return { enrolled: false, refundCents: 0 };
  }
  const w = await prisma.workshop.findUnique({ where: { id: workshopId }, select: { hostId: true, startsAt: true, cancelledAt: true } });
  if (!w) throw notFound();
  const { refundCents } = await leavePaidSeat({
    kind: 'workshop', eventId: workshopId, userId, hostId: w.hostId, amountCents: e.amountCents, paymentIntentId: e.paymentIntentId,
    paymentStatus: e.paymentStatus, startsAt: w.startsAt, cancelled: workshopCancelled(w), createdAt: e.createdAt,
  }, now);
  return { enrolled: false, refundCents };
}

/** My enrolments, newest workshop first, with the workshop summary. */
export async function myEnrolments(userId: string) {
  const rows = await prisma.workshopEnrolment.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 100,
    select: { id: true, paymentStatus: true, amountCents: true, createdAt: true, workshop: { select: SELECT } },
  });
  return rows.map(({ workshop, ...e }) => ({ ...e, workshop: { ...workshop, cancelled: workshopCancelled(workshop) } }));
}

export const WorkshopService = {
  listWorkshops, getWorkshop, createWorkshop, updateWorkshop, cancelWorkshop, hostedWorkshops, enrol, leave, myEnrolments,
};
